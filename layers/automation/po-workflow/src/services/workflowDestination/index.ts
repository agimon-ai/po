import type {
  ExecutionAdmission,
  ExecutionControl,
  ExecutionProbe,
  ExecutionReceipt,
  RemoteExecutionService,
  SessionTarget,
} from '@agimon-ai/po-core/sharedModels';
import type {
  PoWorkflowAdmission,
  PoWorkflowAdmissionsService,
  PoWorkflowRunRef,
  PoWorkflowRunsService,
} from '@agimon-ai/po-core/workflow';

import { workflowSha256 } from '../workflowRuntime';
import type { WorkflowStorePort } from '../workflowStore/type';

export interface MountedWorkflowAdmissions extends PoWorkflowAdmissionsService {
  destination(binding: WorkflowDestinationBinding): ReturnType<typeof createWorkflowDestination>;
}

export interface WorkflowDestinationBinding {
  target: SessionTarget;
  authorize(run: PoWorkflowRunRef, operation: 'observe' | ExecutionControl): Promise<boolean>;
}

/** Placement owns the caller-scoped intent, gate and control receipts. */
export function createWorkflowDestination(
  options: WorkflowDestinationBinding & {
    admissions: PoWorkflowAdmissionsService;
    runs: PoWorkflowRunsService;
    supports(input: Extract<ExecutionProbe, { kind: 'workflow' }>): Promise<boolean>;
    store(): WorkflowStorePort | undefined;
    dispatch(run: PoWorkflowRunRef, control: ExecutionControl): Promise<void>;
  },
) {
  const { admissions, runs } = options;
  const target = structuredClone(options.target);
  const unavailable = () => new Error('Workflow execution unavailable.');
  async function compatible(input: ExecutionProbe) {
    if (input.kind !== 'workflow' || input.workspaceId !== target.workspaceId || !admissions.requirements) return false;
    try {
      const { requirements } = await admissions.requirements(input.definition, { job: input.job });
      return (
        requirements.definition.source === input.definition.source &&
        requirements.definition.key === input.definition.key &&
        requirements.revision === input.revision &&
        !!options.store() &&
        (await options.supports(input))
      );
    } catch {
      return false;
    }
  }
  async function registeredRun(run: PoWorkflowRunRef) {
    const row = await options.store()?.readRun(run.runId);
    if (
      !row ||
      row.runId !== run.runId ||
      row.runKey !== run.runKey ||
      row.workspaceId !== run.registryWorkspace ||
      row.ownerSessionId !== run.ownerSessionId
    )
      throw unavailable();
    const value = row.generation;
    if (!Number.isSafeInteger(value) || value < 1) throw unavailable();
    return row;
  }
  async function receipt(result: PoWorkflowAdmission): Promise<ExecutionReceipt> {
    const { attemptId, state } = result;
    if (state === 'pending') return { attemptId, state };
    if (state === 'rejected') return { attemptId, state, reason: 'invalid' };
    const run = result.run;
    return {
      attemptId,
      state,
      generation: (await registeredRun(run)).generation,
      ref: { kind: 'workflow', target: { ...target, sessionId: run.ownerSessionId }, run },
    };
  }
  async function commit(request: ExecutionAdmission): Promise<ExecutionReceipt> {
    const input = structuredClone(request);
    const { attemptId } = input;
    if (input.kind !== 'workflow' || !(await compatible(input)))
      return { attemptId, state: 'rejected', reason: 'incompatible' };
    const overrides = { job: input.job, expectedRevision: input.revision };
    const report = await admissions.validate({ kind: 'launch', definition: input.definition, overrides });
    if (report.errors.length) return { attemptId, state: 'rejected', reason: 'invalid' };
    return receipt(await admissions.launch(attemptId, input.definition, overrides));
  }
  async function recover(attemptId: string) {
    const result = await admissions.read(attemptId);
    return result && receipt(result);
  }
  async function authorized(attemptId: string, operation: 'observe' | ExecutionControl) {
    const result = await admissions.read(attemptId);
    if (result?.state !== 'registered' || !(await options.authorize(result.run, operation))) throw unavailable();
    return result.run;
  }
  const runtime: Pick<RemoteExecutionService, 'observe' | 'control'> = {
    async observe({ attemptId, cursor, limit = 100 }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw unavailable();
      const run = await authorized(attemptId, 'observe');
      const state = await runs.readState(run.runId);
      if (
        !state ||
        state.run.runId !== run.runId ||
        state.run.runKey !== run.runKey ||
        state.run.ownerSessionId !== run.ownerSessionId ||
        state.run.registryWorkspace !== run.registryWorkspace
      )
        throw unavailable();
      const store = options.store();
      if (!store) throw unavailable();
      const { generation } = await registeredRun(run);
      // A bookmark carries only a sequence and digests. Bind it to the complete immutable run identity,
      // not object insertion order. It is not an authorization token.
      const scope = [
        target.networkId,
        target.hostId,
        target.workspaceId,
        target.sessionId,
        attemptId,
        run.ownerSessionId,
        run.registryWorkspace,
        run.runKey,
        run.runId,
        generation,
      ];
      const snapshot = JSON.stringify({ generation, stage: state.stage, outcome: state.outcome });
      const status = await workflowSha256({}, snapshot);
      const bookmark = async (sequence: number, previous: string) =>
        sequence.toString(16).padStart(14, '0') +
        previous +
        (await workflowSha256({}, JSON.stringify([...scope, sequence, previous])));
      const parts = cursor && /^([0-9a-f]{14})([0-9a-f]{64})[0-9a-f]{64}$/u.exec(cursor);
      const offset = parts ? Number.parseInt(parts[1]!, 16) : 0;
      const previous = parts ? parts[2]! : '';
      let resume = !!parts && Number.isSafeInteger(offset) && cursor === (await bookmark(offset, previous));
      // Include the anchor to detect a pruned or missing sequence, even when polling at the tail.
      let page = resume && offset > 0 ? await store.eventsAfter(run.runId, offset - 1, limit + 1) : [];
      if (resume && offset > 0) {
        resume = page[0]?.sequence === offset;
        page = page.slice(1);
      }
      if (!resume || offset === 0) page = await store.eventsAfter(run.runId, 0, limit);
      // Never export event payloads, which can include messages, paths and provider data.
      const events = page.map(({ sequence, kind }) =>
        JSON.stringify({
          sequence,
          kind: ['admitted', 'control', 'repair', 'finalized'].includes(kind) ? kind : 'progress',
        }),
      );
      const next = page.at(-1)?.sequence ?? (resume ? offset : 0);
      const continuation = await bookmark(next, status);
      if (!(await options.authorize(run, 'observe'))) throw unavailable();
      return {
        events,
        cursor: continuation,
        ...((!resume || previous !== status) && { snapshot }),
      };
    },
    async control(input) {
      const request = structuredClone(input);
      if (
        !request.controlId?.trim() ||
        request.controlId === request.attemptId ||
        request.controlId.length > 256 ||
        !['cancel', 'pause', 'resume', 'steer'].includes(request.action) ||
        (request.action === 'steer' && (!request.message?.trim() || request.message.length > 4000))
      )
        throw unavailable();
      const run = await authorized(request.attemptId, request);
      const row = await registeredRun(run);
      if (
        request.generation !== row.generation ||
        row.tombstonedAt !== undefined ||
        (await options.store()?.latestRun(row))?.runId !== run.runId ||
        !(await options.authorize(run, request))
      )
        throw unavailable();
      await options.dispatch(run, request);
    },
  };
  return { compatible, commit, recover, runtime };
}
