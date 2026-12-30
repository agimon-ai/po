import type { ConversationId, EntryId, SubmissionId } from '@agimon-ai/po-agent';
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { SessionIdentityDoc, type PoSessionStorageService } from '@agimon-ai/po-persist';
import { Effect } from 'effect';

import type { PoHeadlessToolCompletionResult } from '../../../exports/headless';
import { customEntryJson } from '../../../server/directHarnessRuntimeHelpers';
import { createResumeSnapshots } from '../../../services/durableResumeSnapshots';
import { runWithHostTelemetry } from '../../../services/hostTelemetry';
import type { HeadlessSessionState } from './headlessSessionState';

const kind = 'goal-check';
const failure = 'Goal usage settlement could not be confirmed.';

// The closed runtime cannot admit writes. Borrow only the original journal, never a
// runtime or a new session. Match the keyed custom write and its atomic resume projections.
async function settleClosed(
  sessions: PoSessionStorageService,
  sessionId: string,
  createdAt: number,
  conversationId: ConversationId,
  receipt: string,
  payload: unknown,
) {
  if (!sessions.openExclusiveExisting) throw new Error(failure);
  const context = withAbortSignal(AbortSignal.timeout(5000), BACKGROUND_CONTEXT);
  const lease = await sessions.openExclusiveExisting(sessionId, context);
  try {
    const storage = lease.storage;
    const record = await storage.findDocument(
      { kind: SessionIdentityDoc.definition.kind, scope: { kind: 'session' } },
      'current',
      context,
    );
    const identity = record && (await storage.document(record.id, 'current', context));
    if (
      identity?.value.id !== sessionId ||
      identity.value.createdAt !== createdAt ||
      !(await storage.conversation(conversationId, context))
    )
      throw new Error(failure);
    const data = customEntryJson(kind, payload);
    const requestId = 'po:custom-entry:' + receipt;
    const old = await storage.submissionByRequest(conversationId, requestId, context);
    if (old) {
      const entry =
        old.type === 'write' && old.status === 'done' && old.entry !== undefined
          ? (await storage.entry(old.entry, context))?.entry
          : undefined;
      if (
        entry?.conversationId !== conversationId ||
        entry.kind !== kind ||
        JSON.stringify(entry.data) !== JSON.stringify(data)
      )
        throw new Error(failure);
      return;
    }
    const entry = await storage.mintId<EntryId>();
    const id = await storage.mintId<SubmissionId>();
    await lease.assertWritable();
    context.abortSignal?.throwIfAborted();
    const result = await createResumeSnapshots(storage).storage.commit(
      [
        [
          { type: 'entry', value: { id: entry, conversationId, kind, data } },
          { type: 'submission', value: { id, conversationId, type: 'write', status: 'done', entry, requestId } },
        ],
      ],
      () => {},
      context,
    );
    if (result.kind !== 'stored' || result.stored !== 1) throw new Error(failure);
  } finally {
    await lease.release(BACKGROUND_CONTEXT);
  }
}

export async function admitGoalUsage(
  shared: HeadlessSessionState,
  { goalId, conversationId }: { goalId: string; conversationId: string },
) {
  const {
    runtime,
    platform: { sessions },
  } = shared;
  const { sessionId, lane } = runtime;
  const stale = () => shared.disposed || runtime.lane !== lane;
  const { id, createdAt } = await runtime.readSessionIdentity();
  if (
    typeof goalId !== 'string' ||
    !goalId ||
    stale() ||
    String(lane.id) !== conversationId ||
    id !== sessionId ||
    !createdAt
  )
    throw new Error('Goal check admission changed.');
  const receipt = crypto.randomUUID();
  return {
    stale,
    bindResponse(result: PoHeadlessToolCompletionResult) {
      const response = structuredClone(result);
      let settlement: Promise<void> | undefined;
      const write = async (discarded: boolean) => {
        const data = { goalId, ...response, discarded: discarded || stale() };
        if (!shared.disposed) {
          await runtime.appendCustomEntryOnce(kind, data, receipt, conversationId);
          return;
        }
        if (
          (await awaitWithContext(runtime.exited, withAbortSignal(AbortSignal.timeout(5000), BACKGROUND_CONTEXT))) !== 0
        )
          throw new Error(failure);
        await settleClosed(sessions, sessionId, createdAt, lane.id, receipt, data);
      };
      return (discarded: boolean) =>
        (settlement ??= write(discarded).catch(() => {
          // Interrupted invocations may never observe a rejected completion.
          runWithHostTelemetry(shared.platform.telemetry, Effect.logError(failure));
          throw new Error(failure);
        }));
    },
  };
}
