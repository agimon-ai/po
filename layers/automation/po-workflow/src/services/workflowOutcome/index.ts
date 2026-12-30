import type { PoWorkflowReceiptOutcome, PoWorkflowRunRef } from '@agimon-ai/po-core/workflow';
import { Effect, Layer } from 'effect';

import { WorkflowRecoveryError } from '../../dataTypes/workflowErrors';
import type { WorkflowRunRecord } from '../../schemas/workflowEngine';
import { WorkflowOutcomeReaderService } from '../workflowLayers';
import type { WorkflowOutcomeOptions, WorkflowOutcomeReader, WorkflowOutcomeRegistry } from './type';

const PENDING = { pending: true } as const;
const MAX_HOPS = 64;

const sameRef = (a: PoWorkflowRunRef | undefined, b: PoWorkflowRunRef) =>
  a !== undefined &&
  a.runId === b.runId &&
  a.runKey === b.runKey &&
  a.ownerSessionId === b.ownerSessionId &&
  a.registryWorkspace === b.registryWorkspace;

const toOutcomeError = (runId: string, operation: string) => (cause: unknown) =>
  new WorkflowRecoveryError({
    message: cause instanceof Error ? cause.message : String(cause),
    code: 'WORKFLOW_OUTCOME_READ_FAILED',
    context: { runId, operation },
    cause,
  });

/** Parked on approval or awaiting automatic recovery: the run will continue, so nothing is final. */
async function settled(
  registry: WorkflowOutcomeRegistry,
  record: WorkflowRunRecord,
): Promise<PoWorkflowReceiptOutcome | undefined> {
  if (record.stage === 'running') return undefined;
  if (record.stage === 'completed') {
    if (record.outcome === 'success') return 'succeeded';
    if (record.outcome === 'skipped') return 'cancelled';
    if (record.outcome === 'failed') return 'failed';
    return undefined;
  }
  const stopped = record.runId !== undefined && (await registry.hasStopRequest({ runId: record.runId }));
  if (record.outcome === 'failed') return 'failed';
  if (record.outcome === 'interrupted') {
    if (stopped) return 'interrupted';
    // A resume marker or a parked wait means recovery or the person's decision continues the run.
    return record.resume !== undefined || record.wait !== undefined ? undefined : 'interrupted';
  }
  return stopped ? 'interrupted' : undefined;
}

const settledEffect = (
  registry: WorkflowOutcomeRegistry,
  record: WorkflowRunRecord,
  runId: string,
): Effect.Effect<PoWorkflowReceiptOutcome | undefined, WorkflowRecoveryError> =>
  Effect.gen(function* () {
    if (record.stage === 'running') return undefined;
    if (record.stage === 'completed') {
      if (record.outcome === 'success') return 'succeeded';
      if (record.outcome === 'skipped') return 'cancelled';
      if (record.outcome === 'failed') return 'failed';
      return undefined;
    }
    const targetRunId = record.runId;
    const stopped =
      targetRunId !== undefined &&
      (yield* Effect.tryPromise({
        try: () => registry.hasStopRequest({ runId: targetRunId }),
        catch: toOutcomeError(runId, 'hasStopRequest'),
      }));
    if (record.outcome === 'failed') return 'failed';
    if (record.outcome === 'interrupted') {
      if (stopped) return 'interrupted';
      return record.resume !== undefined || record.wait !== undefined ? undefined : 'interrupted';
    }
    return stopped ? 'interrupted' : undefined;
  });

/**
 * Effect form of outcome-only evidence lookup, returning typed `WorkflowRecoveryError` if a registry read fails.
 */
export const readWorkflowOutcomeEffect = (
  options: WorkflowOutcomeOptions,
  receipt: PoWorkflowRunRef,
): Effect.Effect<Awaited<ReturnType<WorkflowOutcomeReader['read']>>, WorkflowRecoveryError> =>
  Effect.gen(function* () {
    const registryList = yield* Effect.tryPromise({
      try: () => options.registries(receipt.runId),
      catch: toOutcomeError(receipt.runId, 'registries'),
    });
    for (const registry of registryList) {
      const first = yield* Effect.tryPromise({
        try: () => registry.readRunEvidence(receipt.runId),
        catch: toOutcomeError(receipt.runId, 'readRunEvidence'),
      });
      if (!first) continue;
      if (!sameRef(registry.runRef(first), receipt)) return PENDING;
      const lineage = yield* Effect.tryPromise({
        try: () => registry.readLineageEvidence(receipt.runId),
        catch: toOutcomeError(receipt.runId, 'readLineageEvidence'),
      });
      let current = first;
      for (let hop = 0; hop < MAX_HOPS; hop += 1) {
        const ref = registry.runRef(current);
        if (!ref) return PENDING;
        const next = lineage.filter((candidate) => {
          const own = registry.runRef(candidate);
          return (
            own !== undefined &&
            own.runId !== ref.runId &&
            own.ownerSessionId === ref.ownerSessionId &&
            own.registryWorkspace === ref.registryWorkspace &&
            own.runKey === ref.runKey &&
            sameRef(candidate.recoveredFrom ?? candidate.admission?.previousRun, ref)
          );
        });
        if (next.length > 1) return PENDING;
        if (next.length === 0) {
          const outcome = yield* settledEffect(registry, current, receipt.runId);
          return outcome === undefined ? PENDING : { outcome };
        }
        current = next[0];
      }
      return PENDING;
    }
    return PENDING;
  });

/**
 * Outcome-only evidence for a launch receipt, read from the host's durable store. The receipt (exact run ID,
 * owner, workspace and run key) is the capability. It follows only host-written recovery links naming the exact
 * prior run, and answers `pending` for anything it cannot prove.
 */
export function createWorkflowOutcomeReader({ registries }: WorkflowOutcomeOptions): WorkflowOutcomeReader {
  return {
    async read(receipt) {
      for (const registry of await registries(receipt.runId)) {
        const first = await registry.readRunEvidence(receipt.runId);
        if (!first) continue;
        if (!sameRef(registry.runRef(first), receipt)) return PENDING;
        const lineage = await registry.readLineageEvidence(receipt.runId);
        let current = first;
        for (let hop = 0; hop < MAX_HOPS; hop += 1) {
          const ref = registry.runRef(current);
          if (!ref) return PENDING;
          // A successor names this exact run as its host-written predecessor and sits in the same owner, workspace
          // and run key. A reused run key without that link is some other launch.
          const next = lineage.filter((candidate) => {
            const own = registry.runRef(candidate);
            return (
              own !== undefined &&
              own.runId !== ref.runId &&
              own.ownerSessionId === ref.ownerSessionId &&
              own.registryWorkspace === ref.registryWorkspace &&
              own.runKey === ref.runKey &&
              sameRef(candidate.recoveredFrom ?? candidate.admission?.previousRun, ref)
            );
          });
          // No recorded successor is the tail. Two claimants are ambiguous, so nothing is proven.
          if (next.length > 1) return PENDING;
          if (next.length === 0) {
            const outcome = await settled(registry, current);
            return outcome === undefined ? PENDING : { outcome };
          }
          current = next[0];
        }
        return PENDING;
      }
      return PENDING;
    },
  };
}

export const WorkflowOutcomeReaderLayer = (options: WorkflowOutcomeOptions) =>
  Layer.effect(
    WorkflowOutcomeReaderService,
    Effect.sync(() => createWorkflowOutcomeReader(options)),
  );
