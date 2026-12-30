import type { WorkflowJobView, WorkflowRunView } from '../../../../../types/webWorkflows';

export type WorkflowChildInvocationView = NonNullable<WorkflowRunView['children']>[number]['invocations'][number];

export interface ChildInvocationNode {
  lead: string;
  child: WorkflowChildInvocationView;
  name: string;
}

export interface WorkflowJobTreeModel {
  invocations: readonly ChildInvocationNode[];
  childNames: ReadonlySet<string>;
  roots: readonly WorkflowJobView[];
  doneRootCount: number;
  /** Authoritative progress over planned real jobs (falls back to root counts for legacy runs). */
  progress: { readonly settled: number; readonly total: number };
  reachable: ReadonlySet<string>;
  unattached: readonly ChildInvocationNode[];
  duplicateNames: ReadonlySet<string>;
  childrenOf(parentName: string): readonly ChildInvocationNode[];
  defaultCollapsed(current?: { job: string; step: string }): ReadonlySet<string>;
}

const AUTO_COLLAPSE_MIN_JOBS = 4;

function isSettledJobStatus(status: WorkflowJobView['status']): boolean {
  return status === 'completed' || status === 'skipped';
}

/**
 * Pure job-tree builder shared by Web and Native workflow docks.
 *
 * Groups child invocations under their lead job, preserves orphan/cyclic/duplicate evidence
 * without infinite recursion, and chooses initial collapsed jobs so long completed trees
 * never bury active, waiting, or failed steps.
 */
export function buildJobTree(run: WorkflowRunView): WorkflowJobTreeModel {
  const invocations: ChildInvocationNode[] = (run.children ?? []).flatMap((group) =>
    group.invocations.map((child) => ({
      lead: group.lead,
      child,
      name: `${child.job}:${child.invocationId}`,
    })),
  );
  const childNames = new Set(invocations.map((record) => record.name));
  const counts = new Map<string, number>();
  const byLead = new Map<string, ChildInvocationNode[]>();
  for (const record of invocations) {
    counts.set(record.name, (counts.get(record.name) ?? 0) + 1);
    const list = byLead.get(record.lead);
    if (list === undefined) byLead.set(record.lead, [record]);
    else list.push(record);
  }
  const duplicateNames = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) duplicateNames.add(name);
  }

  const jobsByName = new Map<string, WorkflowJobView[]>();
  for (const job of run.jobs) {
    const list = jobsByName.get(job.name);
    if (list === undefined) jobsByName.set(job.name, [job]);
    else list.push(job);
  }

  const roots = run.jobs.filter((job) => !childNames.has(job.name));
  const doneRootCount = roots.filter((job) => isSettledJobStatus(job.status)).length;
  const progress =
    run.jobProgress !== undefined
      ? { settled: run.jobProgress.settled, total: run.jobProgress.total }
      : { settled: doneRootCount, total: roots.length };

  const reachable = new Set<string>();
  const markReachable = (name: string): void => {
    for (const child of byLead.get(name) ?? []) {
      if (reachable.has(child.name)) continue;
      reachable.add(child.name);
      if (!jobsByName.has(child.name)) continue;
      markReachable(child.name);
    }
  };
  for (const job of roots) markReachable(job.name);

  const unattached = invocations.filter(({ name }) => !reachable.has(name));

  const childrenOf = (parentName: string): readonly ChildInvocationNode[] => byLead.get(parentName) ?? [];

  const defaultCollapsed = (current?: { job: string; step: string }): ReadonlySet<string> => {
    const collapsed = new Set<string>();
    if (run.jobs.length < AUTO_COLLAPSE_MIN_JOBS) return collapsed;
    const hasUnfinished = run.jobs.some((job) => !isSettledJobStatus(job.status));
    if (!hasUnfinished) return collapsed;

    const hasActiveDescendant = (jobName: string, seen: Set<string>): boolean => {
      if (seen.has(jobName)) return false;
      seen.add(jobName);
      for (const child of byLead.get(jobName) ?? []) {
        if (current?.job === child.name) return true;
        const recorded = jobsByName.get(child.name) ?? [];
        if (recorded.length === 0) {
          if (child.child.state !== 'completed') return true;
        } else if (recorded.some((candidate) => !isSettledJobStatus(candidate.status))) {
          return true;
        }
        if (hasActiveDescendant(child.name, seen)) return true;
      }
      return false;
    };

    for (const job of run.jobs) {
      if (!isSettledJobStatus(job.status)) continue;
      if (current?.job === job.name) continue;
      if (hasActiveDescendant(job.name, new Set())) continue;
      collapsed.add(job.name);
    }
    return collapsed;
  };

  return {
    invocations,
    childNames,
    roots,
    doneRootCount,
    progress,
    reachable,
    unattached,
    duplicateNames,
    childrenOf,
    defaultCollapsed,
  };
}
