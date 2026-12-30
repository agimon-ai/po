import type {
  Choice,
  CommandRef,
  CommandTemplate,
  RunConfig,
  Workflow,
  WorkflowInput,
} from '../../schemas/workflowEngine';
import type { ExecutionSelection, WorkflowSelectionWarning } from './type';
export type { ExecutionSelection, WorkflowSelectionWarning } from './type';

/** Only structural labels and declared outcomes belong in warning summaries. */
export function summarizeSelectionWarnings<T extends { code: string; resolution: string; location?: string }>(
  warnings: readonly T[],
): T[] {
  const distinct = new Map<string, T>();
  for (const warning of warnings) {
    distinct.set([warning.code, warning.resolution, warning.location].join(':'), warning);
    if (distinct.size === 16) break;
  }
  return [...distinct.values()];
}

/** One plain sentence per fallback, for results an assistant reads and relays. */
export function selectionWarningLines(
  warnings: readonly Pick<WorkflowSelectionWarning, 'code' | 'resolution' | 'location'>[] = [],
): string[] {
  return warnings.map(({ code, resolution, location }) => {
    if (code === 'WORKFLOW_IMPLICIT_PRESET') return 'Note: a step names no preset, so it uses the host default preset.';
    if (code === 'WORKFLOW_INACTIVE_CONFIG') return 'Note: settings for commands this run does not use are ignored.';
    const asked = location === undefined || location === 'launch.choice' ? 'The requested' : "A step's";
    const used = resolution === 'default' ? 'the default choice' : 'inherited settings';
    return `Note: ${asked} model choice is not declared, so ${used} apply instead. Tell the person.`;
  });
}

export function applyWorkflowInputDefaults(
  declarations: Record<string, WorkflowInput> | readonly { name: string; default?: string }[] | undefined,
  provided: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const entries = Array.isArray(declarations)
    ? declarations.map((def) => [def.name, def] as const)
    : Object.entries(declarations ?? {});
  const defaults = entries.flatMap(([name, def]) =>
    !Object.hasOwn(provided, name) && def.default !== undefined ? [[name, def.default]] : [],
  );
  return { ...Object.fromEntries(defaults), ...provided };
}

export function resolveWorkflowChoice({
  entryChoice,
  stepChoice,
  launchChoice,
  choices = {},
  location,
}: {
  entryChoice?: string;
  stepChoice?: string;
  launchChoice?: string;
  choices?: Record<string, Choice>;
  /** Static structural path, never a prompt, input value or user-supplied label. */
  location?: string;
}) {
  const fallback = Object.hasOwn(choices, 'default') ? 'default' : undefined;
  const requested = entryChoice ?? stepChoice ?? launchChoice;
  const warnings: WorkflowSelectionWarning[] = [];
  const missing = requested !== undefined && !Object.hasOwn(choices, requested);
  if (missing)
    warnings.push({
      code: 'WORKFLOW_CHOICE_FALLBACK',
      ...(location ? { location } : {}),
      resolution: fallback ?? 'inherited',
    });
  const choiceName = missing ? fallback : (requested ?? fallback);
  return { choiceName, choice: choiceName === undefined ? undefined : choices[choiceName], warnings };
}

export function resolveStepCommand({
  offered,
  commands = {},
  requestedCommand,
  requestedRunner,
  preferInProcess,
}: {
  offered: readonly CommandRef[];
  commands?: Record<string, CommandTemplate>;
  requestedCommand?: string;
  requestedRunner?: string;
  preferInProcess?: boolean;
}): { entry: CommandRef; declared: CommandTemplate } | { error: string } {
  const wanted = requestedCommand ?? requestedRunner;
  const entry =
    wanted !== undefined
      ? offered.find((candidate) => candidate.command === wanted)
      : ((preferInProcess
          ? offered.find(({ command }) => {
              const template = commands[command];
              return Object.hasOwn(commands, command) && typeof template === 'object' && template.inProcess === true;
            })
          : undefined) ?? offered[0]);
  if (!entry)
    return {
      error:
        requestedCommand === undefined
          ? 'Requested runner is not offered by this step'
          : 'command "' + requestedCommand + '" is not offered by this step',
    };
  if (!Object.hasOwn(commands, entry.command)) return { error: 'Step command is not declared under commands' };
  return { entry, declared: commands[entry.command] };
}

export function resolveEffectiveRunConfig({
  stepRunConfig,
  entryRunConfig,
  choiceRunConfig,
  profile,
  implicitStepPreset,
}: {
  stepRunConfig?: RunConfig;
  entryRunConfig?: RunConfig;
  choiceRunConfig?: RunConfig;
  profile?: string;
  implicitStepPreset?: string;
}) {
  const runConfig: RunConfig = {
    ...(profile === undefined ? {} : { profile }),
    ...stepRunConfig,
    ...entryRunConfig,
    ...choiceRunConfig,
  };
  const warnings: WorkflowSelectionWarning[] = [];
  if (implicitStepPreset !== undefined && !Object.hasOwn(runConfig, 'preset')) {
    runConfig.preset = implicitStepPreset;
    warnings.push({ code: 'WORKFLOW_IMPLICIT_PRESET', resolution: 'implicit-preset' });
  }
  return { runConfig, warnings };
}

/** Keep workflow hooks and job hooks intact. Unknown targets cannot safely narrow the graph. */
export function collectReachableExecution(workflow: Workflow, selection: ExecutionSelection = {}): Workflow {
  const { job, childJob, repair } = selection;
  const scoped = { ...workflow, repair: repair ? workflow.repair : undefined, 'child-jobs': undefined };
  if (childJob !== undefined) {
    const children = workflow['child-jobs'];
    if (!children || !Object.hasOwn(children, childJob)) return workflow;
    return { ...scoped, jobs: {}, 'child-jobs': { [childJob]: children[childJob] } };
  }
  if (job === undefined) return scoped;
  const reachable = new Set([job]);
  for (const name of reachable) {
    if (!Object.hasOwn(workflow.jobs, name)) return scoped;
    const needs = workflow.jobs[name].needs;
    for (const dependency of typeof needs === 'string' ? [needs] : (needs ?? [])) reachable.add(dependency);
  }
  return { ...scoped, jobs: Object.fromEntries(Object.entries(workflow.jobs).filter(([name]) => reachable.has(name))) };
}
