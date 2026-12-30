import { WorkflowCapabilityError, type WorkflowCapabilityNeed } from '../../dataTypes/WorkflowCapabilityError';
import type { CommandRef, Step, Workflow } from '../../schemas/workflowEngine';
import { commandTemplateOf } from '../WorkflowParserService';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { collectReachableExecution, resolveStepCommand } from '../workflowSelection';

export const STEP_SEPARATOR = ' › ';

/** One step and where it sits, as a reader finds it in the file. */
export interface LocatedStep {
  step: Step;
  location: string;
}

function stepLabel(step: Step, index: number): string {
  return step.name ?? step.id ?? `step ${String(index + 1)}`;
}

/** Every step a workflow can run, parallel ones included, each with where it is. */
export function collectSteps(workflow: Workflow): LocatedStep[] {
  const located: LocatedStep[] = [];
  const walk = (steps: readonly Step[] | undefined, where: string): void => {
    for (const [index, step] of (steps ?? []).entries()) {
      const location = `${where}${STEP_SEPARATOR}${stepLabel(step, index)}`;
      if (step.parallel) {
        walk(step.parallel as Step[], location);
        continue;
      }
      located.push({ step, location });
    }
  };
  walk(workflow.pre?.steps, 'pre');
  walk(workflow.post?.steps, 'post');
  walk(workflow.repair?.steps, 'repair');
  for (const catalog of ['jobs', 'child-jobs'] as const) {
    for (const [name, job] of Object.entries(workflow[catalog] ?? {})) {
      walk(job.preJob?.steps, `${catalog}.${name}.preJob`);
      walk(job.steps, `${catalog}.${name}`);
      walk(job.postJob?.steps, `${catalog}.${name}.postJob`);
    }
  }
  return located;
}

/**
 * Where a workflow needs a shell, as a host without one refuses it before any effect: shell steps
 * and conditions, background services, jobTools, managed child scripts and interactive triggers.
 * A customRun step, or a templated step offering an in-process command, runs without one.
 */
export function shellDependencies(
  workflow: Workflow,
  selection: { job?: string; command?: string; runner?: string } = {},
): WorkflowCapabilityNeed[] {
  workflow = collectReachableExecution(workflow, { job: selection.job });
  const needs: WorkflowCapabilityNeed[] = [];
  for (const { step, location } of collectSteps(workflow)) {
    if (step.if !== undefined) needs.push({ location, feature: 'shell condition' });
    if (step.customRun) continue;
    const script = location.startsWith('child-jobs.') ? 'managed child script' : 'shell step';
    if (step.run !== undefined) needs.push({ location, feature: script });
    else if (Array.isArray(step.interactiveRun)) {
      const offered = step.interactiveRun as CommandRef[];
      const runner = selection.runner ?? workflow.runner;
      const chosen = resolveStepCommand({
        offered,
        commands: workflow.commands,
        requestedCommand: selection.command,
        requestedRunner: offered.some((ref) => ref.command === runner) ? runner : undefined,
        preferInProcess: true,
      });
      if ('error' in chosen || !commandTemplateOf(chosen.declared).inProcess)
        needs.push({ location, feature: 'shell command template' });
    } else if (step.interactiveRun !== undefined) needs.push({ location, feature: 'interactive shell step' });
  }
  for (const catalog of ['jobs', 'child-jobs'] as const) {
    for (const [name, job] of Object.entries(workflow[catalog] ?? {})) {
      if (job.if !== undefined) needs.push({ location: `${catalog}.${name}`, feature: 'shell condition' });
      if (job.tools !== undefined) needs.push({ location: `${catalog}.${name}`, feature: 'jobTools' });
    }
  }
  if (workflow.tools !== undefined) needs.push({ location: 'workflow', feature: 'jobTools' });
  for (const phase of ['pre', 'post'] as const) {
    for (const service of workflow[phase]?.services ?? [])
      needs.push({ location: `${phase}${STEP_SEPARATOR}${service.name}`, feature: 'background service' });
  }
  if (workflow.on?.agent_decision) needs.push({ location: 'on.agent_decision', feature: 'interactive trigger' });
  return needs;
}

/** Refuse, before any effect, a workflow that needs a shell this runtime does not mount. */
export function assertShellCapability(
  workflow: Workflow,
  runtime: Pick<WorkflowRuntimeContext, 'shell'>,
  selection?: Parameters<typeof shellDependencies>[1],
): void {
  if (runtime.shell !== undefined) return;
  const needs = shellDependencies(workflow, selection);
  if (needs.length === 0) return;
  throw new WorkflowCapabilityError({
    code: 'WORKFLOW_SHELL_UNAVAILABLE',
    message: `This host has no shell, so it cannot run: ${needs.map((need) => `${need.feature} at ${need.location}`).join('; ')}.`,
    needs,
  });
}
