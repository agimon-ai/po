import {
  parsePoWorkflowAllocation,
  type PoWorkflowAdmission,
  type PoWorkflowAdmissionRequest,
  type PoWorkflowAdmissionsService,
} from '@agimon-ai/po-core/workflow';
import { Cause, Effect, Exit } from 'effect';

import {
  workflowBoundaryCause,
  type WorkflowBoundaryFailure,
  WorkflowRefusal,
} from '../../dataTypes/workflowBoundaryFailure';
import type { WorkflowAdmissionMetadata, WorkflowRunRecord } from '../../schemas/workflowEngine';
import { runWorkflowBoundary } from '../workflowInvocation';
import { createUnmountedWorkflowInvocation, workflowPromise, workflowSha256 } from '../workflowRuntime';
import { createKeyedSemaphore } from '../workflowRuntime/concurrency';
import type { WorkflowAdmissionsOptions } from './type';
/** Request identity ignores object insertion order and omitted optional fields, not supplied values. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

export function createWorkflowAdmissions(options: WorkflowAdmissionsOptions): PoWorkflowAdmissionsService {
  const reservations = createKeyedSemaphore<string>();
  const invocation = options.invocation ?? createUnmountedWorkflowInvocation();
  const discover = options.requirements;
  const requirements: PoWorkflowAdmissionsService['requirements'] =
    discover === undefined
      ? undefined
      : async (definition, settings) =>
          structuredClone(await discover(structuredClone(definition), structuredClone(settings)));
  const evidence: Effect.Effect<WorkflowRunRecord[], WorkflowBoundaryFailure> = Effect.gen(function* () {
    const registries = yield* workflowPromise(() => options.registries());
    const records = yield* Effect.forEach(registries, (registry) => workflowPromise(() => registry.listRunEvidence()), {
      concurrency: 8,
    });
    return records.flat();
  });
  const lookup = (attemptId: string): Effect.Effect<PoWorkflowAdmission | undefined, WorkflowBoundaryFailure> =>
    Effect.gen(function* () {
      const intent = yield* workflowPromise(() => options.journal.readAdmission(options.sessionId, attemptId));
      const records = yield* evidence;
      const record = records.find(
        (item) =>
          item.admission?.attemptId === attemptId &&
          (intent
            ? item.admission.admissionId === intent.metadata.admissionId
            : item.admission.ownerSessionId === options.sessionId),
      );
      if (record?.admission && record.runId)
        return {
          attemptId,
          admissionId: record.admission.admissionId,
          state: 'registered' as const,
          run: {
            runId: record.runId,
            runKey: record.runKey,
            registryWorkspace: record.workspace,
            ownerSessionId: record.admission.ownerSessionId,
          },
          binding: structuredClone(record.admission.binding),
        };
      if (!intent) return undefined;
      if (intent.rejected)
        return {
          attemptId,
          admissionId: intent.metadata.admissionId,
          state: 'rejected' as const,
          errors: intent.rejected,
        };
      return {
        attemptId,
        admissionId: intent.metadata.admissionId,
        state: 'pending' as const,
        binding: structuredClone(intent.metadata.binding),
      };
    });
  const read = (attemptId: string) => runWorkflowBoundary(invocation, 'read_admission', lookup(attemptId));
  const submit = (attemptId: string, request: PoWorkflowAdmissionRequest): Promise<PoWorkflowAdmission> =>
    runWorkflowBoundary(
      invocation,
      request.kind,
      Effect.gen(function* () {
        if (typeof attemptId !== 'string' || !attemptId.trim() || attemptId.length > 512)
          return yield* new WorkflowRefusal({ message: 'Invalid workflow attempt ID.' });
        request = structuredClone(request);
        const admissionId = crypto.randomUUID();
        let previous: WorkflowRunRecord | undefined;
        if (request.kind === 'recover') {
          const ref = request.previousRun;
          previous = (yield* evidence).find(
            (record) =>
              record.runId === ref.runId &&
              record.runKey === ref.runKey &&
              record.workspace === ref.registryWorkspace &&
              (record.admission?.ownerSessionId ?? record.env?.PO_SESSION_ID) === ref.ownerSessionId &&
              (ref.ownerSessionId === options.sessionId || record.admission?.launcherSessionId === options.sessionId),
          );
        }
        const association =
          request.kind === 'launch' ? request.overrides?.policy : previous?.admission?.binding?.association;
        const metadata: WorkflowAdmissionMetadata = {
          attemptId,
          admissionId,
          reason: request.kind,
          // A trusted launcher may admit into another session of this workspace; the launcher stays this session.
          ownerSessionId:
            previous?.admission?.ownerSessionId ??
            (request.kind === 'recover'
              ? request.previousRun.ownerSessionId
              : (request.overrides?.targetSessionId ?? options.sessionId)),
          launcherSessionId: previous?.admission?.launcherSessionId ?? options.sessionId,
          previousRun: request.kind === 'recover' ? request.previousRun : undefined,
          binding: association
            ? { association: structuredClone(association), epoch: { admissionId, operationId: crypto.randomUUID() } }
            : undefined,
        };
        // The journal's source is this capability's session, even when recovery keeps a prior policy source.
        // A slower digest must not let a later request claim the same attempt first.
        const reserved = yield* reservations(
          attemptId,
          Effect.gen(function* () {
            const requestHash = yield* workflowPromise(() =>
              workflowSha256(options, JSON.stringify(canonical(request))),
            );
            return yield* workflowPromise(() =>
              options.journal.reserveAdmission({
                metadata: { ...metadata, launcherSessionId: options.sessionId },
                requestHash,
              }),
            );
          }),
        );
        if (reserved.fresh) {
          // Once reserved, an unknown failure is not a rejection and never authorizes replay.
          const checked = yield* Effect.exit(workflowPromise(() => options.validate(request)));
          if (Exit.isFailure(checked)) options.reportFailure(workflowBoundaryCause(Cause.squash(checked.cause)));
          else if (checked.value.errors.length) {
            yield* workflowPromise(() =>
              options.journal.rejectAdmission(
                reserved.intent,
                checked.value.errors.map((error) => error.message),
              ),
            );
          } else {
            const { allocation } = checked.value;
            const launched = yield* Effect.exit(
              workflowPromise(() =>
                options.execute(request, {
                  ...metadata,
                  ...(allocation === undefined ? {} : { allocation: parsePoWorkflowAllocation(allocation) }),
                }),
              ),
            );
            if (Exit.isFailure(launched)) options.reportFailure(workflowBoundaryCause(Cause.squash(launched.cause)));
          }
        }
        return (yield* lookup(attemptId))!;
      }).pipe(Effect.uninterruptible),
    );
  return {
    ...(requirements === undefined ? {} : { requirements }),
    validate: (request) => options.validate(structuredClone(request)),
    launch: (attemptId, definition, overrides = {}) => submit(attemptId, { kind: 'launch', definition, overrides }),
    recover: (attemptId, previousRun, recovery = {}) =>
      submit(attemptId, { kind: 'recover', previousRun, options: recovery }),
    read,
    registerPolicy: options.registerPolicy,
  };
}
