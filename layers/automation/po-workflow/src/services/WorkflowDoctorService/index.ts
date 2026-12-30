import type { CommandRef, Step, Workflow } from '../../schemas/workflowEngine';
import { collectSteps, shellDependencies, STEP_SEPARATOR } from '../workflowCapabilities';
import { compatibleRunners } from '../WorkflowCatalogService';
import { findWorkflowPaths } from '../workflowDiscovery';
import { resolve } from '../workflowHost/path';
import { commandTemplateOf, WorkflowParserService } from '../WorkflowParserService';
import { collectReachableExecution, resolveStepCommand, resolveWorkflowChoice } from '../workflowSelection';
import { diagnoseWorkflowBindings } from './bindings';
import type { WorkflowDiagnostic, WorkflowDoctorOptions, WorkflowDoctorReport } from './types';

const INVALID_WORKFLOW_PREFIX = 'Invalid workflow:';
const PROBLEM_SEPARATOR = /\n\s*- /;
const INPUT_REFERENCE = /\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}/g;
const WORKFLOW_DISPATCH_TRIGGER = 'workflow_dispatch';

function referencesIn(value: unknown, pattern: RegExp): Set<string> {
  const found = new Set<string>();
  for (const match of JSON.stringify(value ?? null).matchAll(pattern)) {
    if (match[1] !== undefined) found.add(match[1]);
  }
  return found;
}

/** The customRun entries of a step: one entry any runner runs, or one per runner. */
function customRunEntries(customRun: Step['customRun']): { runner?: string; runConfig?: Record<string, unknown> }[] {
  if (!customRun) return [];
  if (typeof (customRun as { prompt?: unknown }).prompt === 'string') {
    const entry = customRun as { runConfig?: Record<string, unknown> };
    return [entry.runConfig === undefined ? {} : { runConfig: entry.runConfig }];
  }
  return Object.entries(customRun as Record<string, { runConfig?: Record<string, unknown> }>).map(
    ([runner, entry]) => ({ runner, ...(entry.runConfig === undefined ? {} : { runConfig: entry.runConfig }) }),
  );
}

/** The problems the parser reports together, one diagnostic each. */
function parseProblems(message: string): string[] {
  if (!message.startsWith(INVALID_WORKFLOW_PREFIX)) return [message];
  return message
    .slice(INVALID_WORKFLOW_PREFIX.length)
    .split(PROBLEM_SEPARATOR)
    .map((problem) => problem.trim())
    .filter((problem) => problem.length > 0);
}

/**
 * Check one workflow before anything runs it.
 *
 * Everything the parser refuses comes back as errors, one per problem. On top
 * of that, what only shows up once a step runs:
 * - runConfig keys nothing reads. A key a host does not know, such as a
 *   misspelled `prest`, would otherwise run the step on defaults or fail it
 *   mid-run. Which keys are known depends on the host, so they are errors only
 *   when `runConfigKeys` names the host's own; without them, keys a templated
 *   step's command does not read are warnings.
 * - A job needing one that does not exist.
 * - Runner maps no runner satisfies, customRun steps no terminal can run, and
 *   `${{ inputs.X }}` for inputs the workflow does not declare.
 */
export async function diagnoseWorkflow(
  workflowPath: string,
  options: WorkflowDoctorOptions,
  savedDefinition?: Workflow,
): Promise<WorkflowDoctorReport> {
  options.signal?.throwIfAborted();
  const path = resolve(options.runtime.cwd, workflowPath);
  const parser = options.parser ?? new WorkflowParserService(options.runtime);
  let workflow: Workflow;
  try {
    workflow = savedDefinition ?? (await parser.parseWorkflowFile(path));
  } catch (error) {
    options.signal?.throwIfAborted();
    // YAML parser snippets can contain credentials. Binding previews return the reason, never source lines.
    const message =
      options.bindings && error instanceof Error && 'reason' in error
        ? String(error.reason)
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      path,
      diagnostics: parseProblems(message).map((problem) => ({
        level: 'error',
        code: 'invalid-workflow',
        message: problem,
      })),
    };
  }

  const diagnostics: WorkflowDiagnostic[] = [];
  const hostKeys = options.runConfigKeys === undefined ? undefined : new Set(options.runConfigKeys);
  const renamed = options.renamedRunConfigKeys ?? {};
  const renamedTo = (key: string): string | undefined => (Object.hasOwn(renamed, key) ? renamed[key] : undefined);
  const notHostSetting = (key: string): string => {
    const replacement = renamedTo(key);
    return replacement === undefined
      ? `runConfig key "${key}" is not a host setting.`
      : `runConfig.${key} was renamed to ${replacement}.`;
  };
  const reads = (command: string): Set<string> | undefined => {
    const declared = workflow.commands?.[command];
    if (declared === undefined) return undefined;
    const { run } = commandTemplateOf(declared);
    // An in-process command with no shell form reads only the host's keys.
    return new Set(run === undefined ? [] : parser.templateVariables(run));
  };
  const unknownKeys = (keys: Iterable<string>, known: ReadonlySet<string>): string[] =>
    [...new Set(keys)].filter((key) => !known.has(key));

  const selection = options.bindings ?? options.selection ?? {};
  const runnerName = selection.runner ?? workflow.runner;
  const reachable = new Set(
    collectSteps(collectReachableExecution(workflow, { job: selection.job })).map(({ step }) => step),
  );
  for (const { step, location } of collectSteps(workflow)) {
    const active = reachable.has(step);
    if (location.startsWith('child-jobs.') && referencesIn(step.run, INPUT_REFERENCE).size > 0) {
      diagnostics.push({
        level: 'error',
        code: 'unsafe-child-input',
        location,
        message: 'Child script inputs must use the typed stdin bridge, not shell command interpolation.',
      });
    }
    if (
      active &&
      !step.customRun &&
      !step.uses &&
      !Array.isArray(step.interactiveRun) &&
      ![step.run, step.interactiveRun].some((command) =>
        typeof command === 'string'
          ? command.trim().length > 0
          : command && Object.values(command).some((value) => value.trim().length > 0),
      )
    ) {
      diagnostics.push({
        level: 'error',
        code: 'unresolved-step',
        location,
        message: 'No local command is available for this step.',
      });
    }
    const stepKeys = Object.keys(step.runConfig ?? {});
    // A templated step runs through one of the commands it offers, whose
    // templates read runConfig values; a host running it in-process also reads
    // its own keys. The step's runConfig is shared by every command it offers,
    // while a command's own runConfig is that command's alone.
    if (Array.isArray(step.interactiveRun)) {
      const refs = step.interactiveRun as CommandRef[];
      const offeredReads = refs.map((ref) => reads(ref.command) ?? new Set<string>());
      const selected = resolveStepCommand({
        offered: refs,
        commands: workflow.commands,
        requestedCommand: selection.command,
        requestedRunner: refs.some((ref) => ref.command === runnerName) ? runnerName : undefined,
        preferInProcess: options.runtime.workflowHost.platform === 'edge' || options.runtime.shell === undefined,
      });
      if (active) {
        if ('error' in selected)
          diagnostics.push({ level: 'error', code: 'invalid-command', location, message: selected.error });
        else {
          const { warnings } = resolveWorkflowChoice({
            entryChoice: selected.entry.choice,
            stepChoice: step.choice,
            choices: workflow.choices,
          });
          for (const warning of warnings)
            diagnostics.push({
              level: 'warning',
              code: warning.code,
              location,
              message: 'Using the default or inherited choice settings.',
            });
        }
      }
      const report = (key: string, commands: string, enabled = active): void => {
        diagnostics.push({
          level: !enabled || hostKeys === undefined ? 'warning' : 'error',
          code: enabled ? 'unknown-run-config-key' : 'WORKFLOW_INACTIVE_CONFIG',
          location,
          message:
            hostKeys === undefined
              ? `runConfig key "${key}" is not read by ${commands}; a host may still read it (pass the host's keys to check).`
              : renamedTo(key) !== undefined
                ? notHostSetting(key)
                : `runConfig key "${key}" is neither a host setting nor read by ${commands}.`,
        });
      };
      const anyCommand = new Set([...offeredReads.flatMap((keys) => [...keys]), ...(hostKeys ?? [])]);
      const offeredNames = refs.map((ref) => `"${ref.command}"`).join(' or ');
      for (const key of unknownKeys(stepKeys, anyCommand)) report(key, `the ${offeredNames} command`);
      for (const [index, ref] of refs.entries()) {
        const own = new Set([...(offeredReads[index] ?? []), ...(hostKeys ?? [])]);
        for (const key of unknownKeys(Object.keys(ref.runConfig ?? {}), own))
          report(key, `the "${ref.command}" command`, active && 'entry' in selected && selected.entry === ref);
      }
    } else if (step.customRun && hostKeys !== undefined) {
      // A customRun step is the host's alone to run, so its keys are the host's.
      for (const entry of [{ runConfig: step.runConfig }, ...customRunEntries(step.customRun)]) {
        for (const key of unknownKeys(Object.keys(entry.runConfig ?? {}), hostKeys)) {
          const enabled = active && (!('runner' in entry) || !entry.runner || entry.runner === runnerName);
          diagnostics.push({
            level: enabled ? 'error' : 'warning',
            code: enabled ? 'unknown-run-config-key' : 'WORKFLOW_INACTIVE_CONFIG',
            location:
              'runner' in entry && entry.runner ? `${location}${STEP_SEPARATOR}customRun.${entry.runner}` : location,
            message: notHostSetting(key),
          });
        }
      }
    }
    if (step.customRun && step.run === undefined && step.interactiveRun === undefined) {
      diagnostics.push({
        level: 'warning',
        code: 'custom-run-only',
        location,
        message:
          'customRun has no run or interactiveRun fallback, so only a host that runs steps itself can run it; the CLI fails it.',
      });
    }
  }

  if (options.runtime.shell === undefined) {
    for (const need of shellDependencies(workflow, selection)) {
      diagnostics.push({
        level: 'error',
        code: 'shell-unavailable',
        location: need.location,
        message: `This host has no shell, so it cannot run this ${need.feature}.`,
      });
    }
  }

  if (hostKeys !== undefined) {
    for (const [runner, definition] of Object.entries(workflow.runners ?? {})) {
      for (const key of unknownKeys(Object.keys(definition.runConfig ?? {}), hostKeys)) {
        diagnostics.push({
          level: runner === runnerName ? 'error' : 'warning',
          code: runner === runnerName ? 'unknown-run-config-key' : 'WORKFLOW_INACTIVE_CONFIG',
          location: `runners.${runner}`,
          message: notHostSetting(key),
        });
      }
    }
  }

  const jobs = new Set(Object.keys(workflow.jobs));
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const needs = job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];
    for (const needed of needs.filter((candidate) => !jobs.has(candidate))) {
      diagnostics.push({
        level: 'error',
        code: 'unknown-job',
        location: `jobs.${name}`,
        message: `needs "${needed}", which is not a job.`,
      });
    }
  }

  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (!job.children) continue;
    const leadTimeout = job.steps.find((step) => step.interactiveRun || step.customRun)?.['timeout-minutes'];
    if (leadTimeout === undefined) continue;
    for (const childName of job.children) {
      const child = workflow['child-jobs']?.[childName];
      const timeouts = (child?.steps ?? [])
        .flatMap((step) => step.parallel ?? [step])
        .map((step) => step['timeout-minutes'] ?? 0);
      const childTimeout = Math.max(0, ...timeouts);
      if (leadTimeout < childTimeout) {
        diagnostics.push({
          level: 'warning',
          code: 'child-exceeds-lead-timeout',
          location: `jobs.${name}`,
          message: `Lead timeout ${leadTimeout} minutes is shorter than child "${childName}" step timeout ${childTimeout} minutes; child waits consume the lead timeout.`,
        });
      }
    }
  }

  const runners = compatibleRunners(workflow);
  if (runners !== undefined && runners.length === 0) {
    diagnostics.push({
      level: 'warning',
      code: 'no-common-runner',
      message: 'No runner is offered by every step, so any launch that names a runner fails at a step that lacks it.',
    });
  }

  const dispatch = (workflow.on as Record<string, { inputs?: Record<string, unknown> } | null> | undefined)?.[
    WORKFLOW_DISPATCH_TRIGGER
  ];
  const declaredInputs = new Set(Object.keys(dispatch?.inputs ?? {}));
  const { on: _triggers, 'child-jobs': childJobs, ...rest } = workflow;
  for (const input of referencesIn(rest, INPUT_REFERENCE)) {
    if (declaredInputs.has(input)) continue;
    diagnostics.push({
      level: 'warning',
      code: 'undeclared-input',
      message: `\${{ inputs.${input} }} names an input workflow_dispatch does not declare, so it is empty unless a launch passes it.`,
    });
  }
  for (const [name, child] of Object.entries(childJobs ?? {})) {
    for (const input of referencesIn(child, INPUT_REFERENCE)) {
      if (Object.hasOwn(child.inputs ?? {}, input)) continue;
      diagnostics.push({
        level: 'error',
        code: 'undeclared-child-input',
        location: `child-jobs.${name}`,
        message: `\${{ inputs.${input} }} names an input the child job does not declare.`,
      });
    }
  }

  options.signal?.throwIfAborted();
  const isolation = workflow.isolation ? { isolation: workflow.isolation } : {};
  const declaredName = workflow.name?.trim();
  const name = declaredName ? { name: declaredName } : {};
  if (options.bindings) {
    const bindings = await diagnoseWorkflowBindings(workflow, options);
    options.signal?.throwIfAborted();
    return {
      path,
      diagnostics: [...diagnostics, ...bindings.diagnostics],
      deferred: bindings.deferred,
      ...isolation,
      ...name,
    };
  }
  return { path, diagnostics, ...isolation, ...name };
}

/**
 * Check every workflow a path names: a workflow file, or each workflow file
 * under a directory. A file that does not even parse is one report, not the
 * end of the listing.
 */
export async function diagnoseWorkflows(
  paths: readonly string[],
  options: WorkflowDoctorOptions,
): Promise<WorkflowDoctorReport[]> {
  const parser = options.parser ?? new WorkflowParserService(options.runtime);
  const reports: WorkflowDoctorReport[] = [];
  for (const target of paths) {
    const resolved = resolve(target);
    const info = await options.runtime.fs.fileInfo(resolved, options.runtime.ioContext);
    options.signal?.throwIfAborted();
    if (!info.ok && info.error.code !== 'not_found') {
      reports.push({
        path: resolved,
        diagnostics: [
          {
            level: 'error',
            code: 'workflow-path-unreadable',
            message: `Cannot inspect workflow path: ${info.error.code}.`,
          },
        ],
      });
      continue;
    }
    // Missing files get the parser's usual workflow-not-found diagnostic.
    if (!info.ok || info.value.kind !== 'directory') {
      reports.push(await diagnoseWorkflow(resolved, { ...options, parser }));
      continue;
    }
    for (const relativePath of (await findWorkflowPaths(options.runtime, resolved)).sort()) {
      reports.push(await diagnoseWorkflow(resolve(resolved, relativePath), { ...options, parser }));
    }
  }
  return reports;
}
