import { LiveDoc, type SubmissionId } from '@agimon-ai/po-agent';
import { humanInputProjection, projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import { poForbidden } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';

import type { HumanActor, HumanAuthor } from '../schemas/humanIdentity';
import type { HeldInput } from '../services/durableQueue';
import { assertAssistantOn, canDispatchAssistantInput } from './directHarnessRuntimeAdmission';
import { PO_ENTRY_KIND } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { cancelStopRelease } from './directHarnessRuntimeStopHold';

// Read final receipt membership, including steering. Neither transcript position nor a verified
// sender alone proves interactive intent: automatic queue entries can have a verified author.
export async function settledInputs<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  inputs: SubmissionId[],
  members: Set<string>,
  context: Context,
) {
  const statuses = await Promise.all(
    inputs.map(async (id) => {
      const submission = await scope.harness.submission(id, context);
      if (!submission) throw new Error(`Settled submission ${id} is unavailable`);
      return submission.status(context);
    }),
  );
  let personRequestId: string | undefined;
  for (const status of statuses) {
    if (!('entry' in status) || status.entry === undefined) continue;
    const raw = await scope.storage.storage.entry(scope.conversation.id, status.entry, context);
    if (!raw) continue;
    for (const entry of projectDurableEntries([raw.entry])) members.add(entry.id);
    const data = raw.entry.data as { inputOrigin?: unknown; humanAuthor?: HumanAuthor } | undefined;
    if (
      statuses.length === 1 &&
      status.type === 'input' &&
      status.status === 'done' &&
      status.conversationId === scope.conversation.id &&
      status.requestId?.trim() &&
      raw.entry.kind === PO_ENTRY_KIND &&
      data?.inputOrigin === 'person' &&
      data.humanAuthor?.sessionId === scope.sessionId &&
      humanInputProjection(data)
    )
      personRequestId = status.requestId;
  }
  return { statuses, personRequestId };
}
// Only the admission marker counts. A sender in message details is display data.
function authoredBy(
  entry: Pick<NonNullable<HeldInput['entry']>, 'kind' | 'data'> | undefined,
  sessionId: string,
  profileId?: string,
) {
  if (!profileId || entry?.kind !== PO_ENTRY_KIND) return false;
  const marker = (entry.data as { humanAuthor?: HumanAuthor } | undefined)?.humanAuthor;
  return marker?.version === 1 && marker.sessionId === sessionId && marker.profileId === profileId;
}

export function laneAuthority<TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) {
  const profile = async (actor: HumanActor) => (await scope.options.resolveHumanIdentity?.(actor))?.profileId;
  return {
    async ownsQueued(actor: HumanActor, id: string) {
      const profileId = await profile(actor);
      const item = (await scope.readRecord()).held.find(
        (q) => q.id === id && (!q.cohort || q.cohort.conversationId === scope.conversation.id),
      );
      return authoredBy(item?.entry, scope.sessionId, profileId);
    },
    async ownsOperation(actor: HumanActor, id: string) {
      const profileId = await profile(actor);
      const conversationId = scope.conversation.id;
      const live = () => scope.harness.snapshot(LiveDoc, conversationId, scope.context);
      const run = (await live())?.run;
      if (!profileId || !run?.inputs.length || run.runId !== id) return false;
      for (const input of run.inputs) {
        const submission = await scope.storage.storage.submission(input, scope.context);
        if (
          submission?.type !== 'input' ||
          submission.status !== 'placed' ||
          submission.conversationId !== conversationId
        )
          return false;
        const placed = await scope.storage.storage.entry(conversationId, submission.entry, scope.context);
        if (!authoredBy(placed?.entry, scope.sessionId, profileId)) return false;
      }
      const current = (await live())?.run;
      return (
        scope.conversation.id === conversationId &&
        current?.runId === id &&
        current.inputs.length === run.inputs.length &&
        current.inputs.every((input, i) => input === run.inputs[i])
      );
    },
    async resumeQueue(actor?: HumanActor) {
      scope.guardUserAdmission();
      await assertAssistantOn(scope.options);
      const profileId = actor && (await profile(actor));
      const record = await scope.readRecord();
      // Pause is lane-wide. Never release a mixed batch or implicitly reauthorize held work.
      for (const item of record.held) {
        if (
          (actor && !authoredBy(item.entry, scope.sessionId, profileId)) ||
          !(await canDispatchAssistantInput(scope.options, item.id))
        )
          throw poForbidden('Waiting message unavailable');
      }
      const generation = await scope.changeRecord((r) => {
        if (r.revision !== record.revision) throw poForbidden('Waiting messages changed');
        r.paused = false;
        delete r.abortOperationId;
        delete r.resumeOnStart;
        delete r.stopped;
        delete r.stoppedAt;
        return scope.stopReleaseGeneration;
      });
      if (scope.stopReleaseGeneration === generation) cancelStopRelease(scope);
      await scope.publish();
      void scope.dispatch().catch((error) => scope.emit({ type: 'error', error: String(error) }));
    },
  };
}
