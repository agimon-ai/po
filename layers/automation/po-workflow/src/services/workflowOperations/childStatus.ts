import type { PoWorkflowChildInvocation, PoWorkflowChildrenStatus } from '@agimon-ai/po-core/workflow';
import { Effect } from 'effect';

import type { WorkflowBoundaryFailure } from '../../dataTypes/workflowBoundaryFailure';
import { parseChildLead } from '../../schemas/workflowChildren';
import type { WorkflowChildStatusError, WorkflowChildUsageSummary } from '../../types/webWorkflows';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { createUnmountedWorkflowInvocation, workflowPromise } from '../workflowRuntime';
import type { WorkflowStorePort } from '../workflowStore/type';
/** Sum session-own invocation usage once, without turning unknown coverage into zero. */
export function summarizeWorkflowChildUsage(children: readonly PoWorkflowChildrenStatus[]): WorkflowChildUsageSummary {
  const invocations = new Map<string, PoWorkflowChildInvocation>();
  for (const lead of children) {
    for (const invocation of lead.invocations) invocations.set(invocation.invocationId, invocation);
  }
  const values = [...invocations.values()];
  const tokens = values.flatMap((value) => (value.usage?.tokens === undefined ? [] : [value.usage.tokens]));
  const costs = values.flatMap((value) => (value.usage?.costUsd === undefined ? [] : [value.usage.costUsd]));
  const tools = values.flatMap((value) => (value.usage?.toolCount === undefined ? [] : [value.usage.toolCount]));
  const summary: WorkflowChildUsageSummary = {
    complete:
      values.length > 0 &&
      tokens.length === values.length &&
      costs.length === values.length &&
      tools.length === values.length,
    invocationCount: values.length,
    tokensKnown: tokens.length,
    costKnown: costs.length,
    toolCountKnown: tools.length,
  };
  if (values.length > 0 && tokens.length === values.length) {
    summary.tokens = tokens.reduce(
      (sum, next) => ({
        input: sum.input + next.input,
        output: sum.output + next.output,
        cacheRead: sum.cacheRead + next.cacheRead,
        cacheWrite: sum.cacheWrite + next.cacheWrite,
        total: sum.total + next.total,
      }),
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    );
  }
  if (values.length > 0 && costs.length === values.length) summary.costUsd = costs.reduce((sum, next) => sum + next, 0);
  if (values.length > 0 && tools.length === values.length)
    summary.toolCount = tools.reduce((sum, next) => sum + next, 0);
  return summary;
}

export interface WorkflowChildStatusProjection {
  children: readonly PoWorkflowChildrenStatus[];
  childUsage: WorkflowChildUsageSummary;
  childStatusErrors?: WorkflowChildStatusError[];
}

function projectChildLead(
  record: Awaited<ReturnType<WorkflowStorePort['listLeads']>>[number],
): PoWorkflowChildrenStatus | undefined {
  const lead = parseChildLead(record);
  if (lead.lead !== record.lead) return undefined;
  const criteria: PoWorkflowChildrenStatus['criteria'][number][] = [];
  for (const [key, value] of Object.entries(lead.criteria)) {
    const definition = lead.definitions[key];
    if (!definition) return undefined;
    criteria.push({
      key,
      description: definition.description,
      verifiedBy: definition.verifiedBy,
      status: value.status,
      ...(value.feedback === undefined ? {} : { feedback: value.feedback }),
      ...(value.invocationId === undefined ? {} : { invocationId: value.invocationId }),
    });
  }
  return {
    lead: lead.lead,
    continuations: lead.continuations,
    maxContinuations: lead.maxContinuations,
    criteria,
    invocations: lead.invocations,
  };
}

/** A projection only. Acceptance must still go through the runtime's caller-bound capability. */
export const readWorkflowChildStatusEffect = (
  store: WorkflowStorePort,
  runId: string,
): Effect.Effect<WorkflowChildStatusProjection | undefined, WorkflowBoundaryFailure> =>
  Effect.gen(function* () {
    const records = yield* workflowPromise(() => store.listLeads(runId));
    if (!records.length) return undefined;
    const children: PoWorkflowChildrenStatus[] = [];
    const errors: WorkflowChildStatusError[] = [];
    for (const record of records) {
      // Isolate malformed records without logging potentially sensitive lead data.
      const projected = yield* Effect.try({
        try: () => projectChildLead(record),
        catch: (cause) => (cause instanceof Error ? cause.name : 'UnknownError'),
      }).pipe(
        Effect.catch((kind) =>
          Effect.logWarning('Failed to parse managed workflow lead', { runId, lead: record.lead, kind }),
        ),
      );
      if (projected) children.push(projected);
      else errors.push({ lead: record.lead, message: 'Managed lead state is corrupt or unsupported.' });
    }
    const childUsage = summarizeWorkflowChildUsage(children);
    if (errors.length) {
      childUsage.complete = false;
      delete childUsage.tokens;
      delete childUsage.costUsd;
      delete childUsage.toolCount;
    }
    return { children, childUsage, ...(errors.length ? { childStatusErrors: errors } : {}) };
  });

export async function readWorkflowChildStatus(
  store: WorkflowStorePort,
  runId: string,
  invocation?: WorkflowInvocation,
): Promise<WorkflowChildStatusProjection | undefined> {
  return runWorkflowBoundary(
    invocation ?? createUnmountedWorkflowInvocation(),
    'read_child_status',
    readWorkflowChildStatusEffect(store, runId),
  );
}
