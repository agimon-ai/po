import { STEP_SESSION_REF_KIND, type WorkflowRunView } from '../../../../../types/webWorkflows';

/** Where a step session sits: the run, job and step whose session reference names it. */
export interface StepPlace {
  run: WorkflowRunView;
  job: string;
  /** The job as a person reads it: a child job's invocation id is left out. */
  jobLabel: string;
  step: string;
}

/**
 * The step this session ran as, found by the exact session reference its owner recorded. A session
 * is one step's agent, so more than one match is a stale record; the latest run started wins.
 */
export function stepPlace(
  parentRuns: readonly WorkflowRunView[],
  sessionId: string | null,
  expectedRunId?: string,
): StepPlace | undefined {
  if (sessionId === null) return undefined;
  let found: StepPlace | undefined;
  for (const run of parentRuns) {
    for (const job of run.jobs) {
      const step = job.steps.find((entry) => entry.ref?.kind === STEP_SESSION_REF_KIND && entry.ref.id === sessionId);
      if (step === undefined) continue;
      if (expectedRunId !== undefined && run.runId === expectedRunId) {
        return { run, job: job.name, jobLabel: jobLabel(run, job.name), step: step.name };
      }
      if (found === undefined || Date.parse(run.startedAt) > Date.parse(found.run.startedAt))
        found = { run, job: job.name, jobLabel: jobLabel(run, job.name), step: step.name };
    }
  }
  return found;
}

/** A child job's progress is recorded as `<job>:<invocationId>`; its invocation names the plain job. */
function jobLabel(run: WorkflowRunView, job: string): string {
  for (const { invocations } of run.children ?? [])
    for (const child of invocations) if (`${child.job}:${child.invocationId}` === job) return child.job;
  return job;
}
