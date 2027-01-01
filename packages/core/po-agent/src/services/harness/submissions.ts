import { type Context, spanFromTraceContext, spanTraceContext, withSpan } from '@agimon-ai/po-contract/context';
import { copyJson, type JsonRepresentation } from '@agimon-ai/po-contract/json';
import type { Tracer } from 'effect';

import { ConversationBusy, ConversationIdle, ReadAfterWrite } from '../../dataTypes/sessionErrors';
import type { ObservedCommit, SessionImpl } from '../session';
import { type EntryMetadata, normalizeEntryMetadata } from '../session/metadata';
import { isSettled } from '../session/signals';
import type { ConversationId, JsonObject, SubmissionId, SubmissionRecord, TaskId, Tx } from '../session/types';
import { executionDecision, executionPhase } from './executionDecision';
import { startRun } from './generation';
import {
  appendInput,
  applyBoundary,
  hasQueuedReset,
  InboxDoc,
  isDisplayOnly,
  isStale,
  pickInputEntry,
  prepareBoundary,
  type QueueModes,
  removeInboxItem,
} from './inbox';
import { LiveDoc, type LiveState } from './live';
import { addSpanLink, inSpan, spanAttributes } from './telemetry';
import type {
  InputEntry,
  InputLifecycleEvent,
  SettledSubmissionRecord,
  Submission,
  SubmissionDraft,
  UserInput,
} from './types';
import { closedError, Waiters } from './util';

type AbortResult = 'aborted' | 'already_placed' | 'settled';
type Admission = { readonly id: SubmissionId; readonly status: 'queued' | 'placed' | 'done' };

/** Admission, waits, and withdrawal of the durable submissions of one Harness. */
export class Submissions {
  // Only the newly created queued record can publish this notification. Rollback, replay and
  // settlement in the admitting transaction cannot signal a request.
  readonly #steers = new WeakMap<SubmissionRecord, TaskId>();
  readonly #tracer: Tracer.Tracer | undefined;
  readonly #session: SessionImpl;
  readonly #now: () => number;
  /** Read at each admission, on the Session line. */
  readonly #queueModes: () => QueueModes;
  /** Enable task scheduling; submitting or waiting asks for progress. */
  readonly #resume: () => void;
  readonly #waiters = new Waiters<SubmissionId, SettledSubmissionRecord>();
  #closed = false;

  constructor(
    session: SessionImpl,
    now: () => number,
    queueModes: () => QueueModes,
    resume: () => void,
    steer: (id: TaskId) => void,
    tracer?: Tracer.Tracer,
    onInputLifecycle?: (event: InputLifecycleEvent) => void,
  ) {
    this.#tracer = tracer;
    this.#session = session;
    this.#now = now;
    this.#queueModes = queueModes;
    this.#resume = resume;
    session.followCommits((publication) => this.#observe(publication, steer, onInputLifecycle));
    session.subscribeClose(() => {
      this.#closed = true;
      this.#waiters.rejectAll(closedError(this.#session));
    });
  }

  /** Admit a submission in one commit; see `admitSubmission()`. */
  async submit(conversationId: ConversationId, draft: SubmissionDraft, context: Context): Promise<Submission> {
    const { id } = await this.#traced(conversationId, draft, context, (span) =>
      this.#session.commitWith(
        (tx) => admitSubmission(tx, conversationId, draft, this.#now(), this.#queueModes(), span, this.#steers),
        span === undefined ? context : withSpan(span, context),
      ),
    );
    return new SubmissionHandle(id, this);
  }

  /**
   * Admit a submission inside the caller's commit `tx`, with the rules of `submit()`. The admission is stored or lost
   * with that commit. It must come before the commit's first table write, another admission's included.
   */
  async admit(tx: Tx, conversationId: ConversationId, draft: SubmissionDraft): Promise<SubmissionId> {
    if (!this.#session.ownsTransaction(tx)) throw new Error('The transaction belongs to another Session');
    // Enforced on every path: admission reads tables only on some (request IDs, an idle boundary, a steer's trace).
    if (tx.hasTableWrite) throw new ReadAfterWrite({ operation: 'submit(tx, draft)' });
    const admission = await this.#traced(conversationId, draft, tx.context, (span) =>
      admitSubmission(tx, conversationId, draft, this.#now(), this.#queueModes(), span, this.#steers),
    );
    return admission.id;
  }

  /** Run one admission in its `pi.durable.submit` span, asking for progress first, as the run it starts needs it. */
  #traced(
    conversationId: ConversationId,
    draft: SubmissionDraft,
    context: Context,
    admit: (span: Tracer.Span | undefined) => Promise<Admission>,
  ): Promise<Admission> {
    this.#resume();
    // Inputs and continues start runs: root traces linked to their callers.
    const startsRun = draft.type !== 'write';
    return inSpan(
      this.#tracer,
      'pi.durable.submit',
      {
        parent: startsRun ? undefined : context.span,
        links: startsRun && context.span !== undefined ? [{ span: context.span, attributes: {} }] : [],
        attributes: { 'submission.type': draft.type, 'conversation.id': conversationId },
      },
      async (span) => {
        const admission = await admit(span);
        spanAttributes(span, { 'submission.id': admission.id, result: admission.status });
        return admission;
      },
    );
  }

  /** Handle for an existing submission, or `undefined`. */
  async get(id: SubmissionId, context: Context): Promise<Submission | undefined> {
    const record = await this.#session.readOnLine((storage) => storage.submission(id, context));
    return record === undefined ? undefined : new SubmissionHandle(record.id, this);
  }

  async status(id: SubmissionId, context: Context): Promise<SubmissionRecord> {
    const record = await this.#session.readOnLine((storage) => storage.submission(id, context));
    if (record === undefined) throw new Error(`Submission ${id} does not exist`);
    return record;
  }

  async wait(id: SubmissionId, context: Context): Promise<SettledSubmissionRecord> {
    this.#resume();
    // Check and register on the line so no settling publication falls between them.
    const found = await this.#session.readOnLine(async (storage) => {
      const record = await storage.submission(id, context);
      if (record === undefined) throw new Error(`Submission ${id} does not exist`);
      if (isSettled(record)) return { promise: Promise.resolve(record) };
      // Close rejects registered waiters synchronously and may begin during the read.
      if (this.#closed) throw closedError(this.#session);
      return { promise: this.#waiters.add(id, context) };
    });
    return found.promise;
  }

  /** Withdraw a queued submission and remove its inbox item; placed inputs and settled submissions are reported. */
  abort(id: SubmissionId, context: Context, conversationId?: ConversationId): Promise<AbortResult | 'not_found'> {
    return this.#session.commitWith(async (tx) => {
      const record = await tx.submission(id);
      if (record === undefined || (conversationId !== undefined && record.conversationId !== conversationId)) {
        return 'not_found';
      }
      if (record.status === 'queued') {
        tx.settleSubmission(id, { status: 'unanswered', reason: 'aborted' });
        await removeInboxItem(tx, record.conversationId, id);
        return 'aborted';
      }
      return record.status === 'placed' ? 'already_placed' : 'settled';
    }, context);
  }

  #observe(
    publication: ObservedCommit,
    steer: (id: TaskId) => void,
    emit?: (event: InputLifecycleEvent) => void,
  ): void {
    // A commit held in memory changes documents only.
    if (publication.kind === 'memory') return;
    for (const change of publication.changes) {
      if (change.type !== 'submission') continue;
      const input = change.value;
      if (input.status === 'queued') {
        const target = this.#steers.get(input);
        if (target !== undefined) {
          this.#steers.delete(input);
          steer(target);
        }
        continue;
      }
      if (isSettled(input)) this.#waiters.resolve(input.id, input);
      if (!emit || input.type !== 'input') continue;
      const { conversationId, requestId, id: submissionId } = input;
      const identity = { conversationId, submissionId, ...(requestId === undefined ? {} : { requestId }) };
      if (input.status === 'done') emit({ ...identity, status: 'done', answer: input.answer });
      else if (input.status === 'unanswered') emit({ ...identity, status: 'unanswered', reason: input.reason });
      else {
        // Read the adopted revision, not a later snapshot that could already belong to a successor.
        for (const doc of publication.changes) {
          if (
            doc.type !== 'document' ||
            doc.kind !== 'change' ||
            doc.conversationId !== conversationId ||
            doc.record.kind !== LiveDoc.definition.kind
          )
            continue;
          const run = (doc.value as LiveState).run;
          if (!run?.runId || !run.inputs.includes(submissionId)) continue;
          // A new run places its first input in this commit; a steer joins already placed inputs.
          const startsRun = publication.changes.some(
            (c) => c.type === 'submission' && c.value.id === run.inputs[0] && c.value.status === 'placed',
          );
          emit({
            ...identity,
            status: 'placed',
            consumingRunId: run.runId,
            effectivePlacement: startsRun ? 'newRun' : 'postTools',
            entryId: input.entry,
          });
          break;
        }
      }
    }
  }
}

class SubmissionHandle implements Submission {
  readonly id: SubmissionId;
  readonly #submissions: Submissions;

  constructor(id: SubmissionId, submissions: Submissions) {
    this.id = id;
    this.#submissions = submissions;
  }

  status(context: Context): Promise<SubmissionRecord> {
    return this.#submissions.status(this.id, context);
  }

  wait(context: Context): Promise<SettledSubmissionRecord> {
    return this.#submissions.wait(this.id, context);
  }

  async abort(context: Context): Promise<AbortResult> {
    const result = await this.#submissions.abort(this.id, context);
    if (result === 'not_found') throw new Error(`Submission ${this.id} does not exist`);
    return result;
  }
}

/** Reject an input entry an untyped caller got wrong: its kind must be a non-empty string outside the `pi.` prefix. */
function checkInputEntry(entry: InputEntry): void {
  const { kind } = entry;
  if (typeof kind !== 'string' || kind.length === 0 || kind.startsWith('pi.')) {
    throw new TypeError(
      `An input entry's kind must be a non-empty string not starting with "pi.", got ${String(kind)}`,
    );
  }
}

/**
 * Admit a submission inside a commit (spec §6); both `Conversation.submit()` forms and conversation-owned compactions
 * share it. A known request ID returns its existing submission without writing. A display-only write (only `kind` and
 * `data`) is appended and settled `done` at once, busy or not, as it changes nothing the model sees; only behind a
 * queued reset it queues, so it lands after the reset instead of before it in the context the reset ends. A busy
 * conversation queues anything else in `pi.inbox`, or rejects `whenBusy: "reject"` input and any continue with
 * `ConversationBusy`; an idle one rejects `whenIdle: "reject"` input with `ConversationIdle`. An idle continue places
 * queued items and starts a run with them and itself, placing no entry of its own. An idle conversation with queued
 * items queues it behind them and runs a final boundary. Otherwise idle input places its entry (`pi.user`, or the
 * input's own) and starts a run, and an idle write appends its entry and settles `done`, or `stale` when its head
 * reaches before the active range.
 */
export async function admitSubmission(
  tx: Tx,
  conversationId: ConversationId,
  draft: SubmissionDraft,
  now: number,
  queueModes: QueueModes,
  span?: Tracer.Span,
  steers?: WeakMap<SubmissionRecord, TaskId>,
): Promise<Admission> {
  if (draft.type === 'input' && draft.entry !== undefined) checkInputEntry(draft.entry);
  // One precedence rule for both placements; validated before any write, so a queued item never fails its boundary.
  const metadata = draft.type === 'input' ? normalizeEntryMetadata(draft.metadata ?? draft.entry?.metadata) : undefined;
  if (draft.type === 'write' && draft.entry.metadata !== undefined) {
    const { metadata: raw, ...rest } = draft.entry;
    const normalized = normalizeEntryMetadata(raw);
    draft = { ...draft, entry: normalized === undefined ? rest : { ...rest, metadata: normalized } };
  }
  if (draft.requestId !== undefined) {
    const existing = await tx.submissionByRequest(conversationId, draft.requestId);
    if (existing !== undefined) {
      if (existing.type !== draft.type) {
        throw new Error(`Request ${draft.requestId} already identifies a submission of type ${existing.type}`);
      }
      return { id: existing.id, status: existing.status === 'unanswered' ? 'done' : existing.status };
    }
  }
  const fields = {
    conversationId,
    requestId: draft.requestId,
    trace: spanTraceContext(span),
    notify: draft.notify,
  };
  if (
    draft.type === 'write' &&
    isDisplayOnly(draft.entry) &&
    !hasQueuedReset((await tx.doc(InboxDoc, conversationId)).items)
  ) {
    const entry = await tx.appendEntry(conversationId, draft.entry);
    const write = { ...fields, type: 'write', status: 'done', entry: entry.id } as const;
    return { id: (await tx.createSubmission(write)).id, status: 'done' };
  }
  const live = await tx.doc(LiveDoc, conversationId);
  const run = live.run;
  const targeted = draft.type === 'input' && draft.expectedRunId !== undefined ? draft : undefined;
  const steering = draft.type === 'input' && draft.whenBusy === 'steer';
  const task = run && steering && (targeted || span !== undefined) ? await tx.task(run.taskId) : undefined;
  const phase = executionPhase(run, undefined, false, task?.abortRequested === true);
  const action = executionDecision(
    phase,
    targeted
      ? {
          type: 'admitSteer',
          targetMatches: !!task && !!run?.runId && run.runId === targeted.expectedRunId,
          taskStatus: task?.state.status,
        }
      : {
          type: draft.whenBusy === 'followUp' ? 'queue' : 'send',
          whenBusy: draft.type === 'continue' ? 'reject' : draft.whenBusy,
          whenIdle: draft.whenIdle,
        },
  );
  switch (action) {
    case 'reject':
      throw new Error('target_ended');
    case 'busyError':
      throw new ConversationBusy({ conversationId });
    case 'idleError':
      throw new ConversationIdle({ conversationId });
  }
  if (targeted && targeted.placementGuard !== undefined && queueModes.canPlaceInput?.(targeted.placementGuard) !== true)
    throw new Error('revoked');
  if (task && span !== undefined) {
    const linked = spanFromTraceContext(task.trace);
    if (linked !== undefined) addSpanLink(span, linked);
  }
  const busy = action !== 'start';
  if (draft.type === 'continue') {
    const boundary = await prepareBoundary(tx, conversationId, queueModes);
    const { id } = await tx.createSubmission({ ...fields, type: 'continue', status: 'placed' });
    // Items an earlier failed run left queued (`afterFailedRun: "keep"`) are placed first and join the run. Its history
    // starts with the failed run's, so `afterRun` hooks see what that run did.
    const { users, first } = await applyBoundary(tx, boundary, 'final', now);
    await startRun(tx, conversationId, live, { inputs: [...users, id], first: live.runFailure?.first ?? first });
    return { id, status: 'placed' };
  }
  // A boundary reads the table, so it is prepared before the first table write; a busy one needs none.
  const boundary = busy ? undefined : await prepareBoundary(tx, conversationId, queueModes);
  if (boundary === undefined || boundary.inbox.items.length > 0) {
    const queued = await tx.createSubmission({
      ...fields,
      type: draft.type,
      status: 'queued',
    });
    const { id } = queued;
    if (action === 'publishSteer' && run) steers?.set(queued, run.taskId);
    // Hosts may leave optional fields `undefined`; drafts take strict JSON.
    const value = copyJson(draft.type === 'write' ? draft.entry : draft.content, {
      omitUndefinedProperties: true,
    });
    const items = (boundary?.inbox ?? (await tx.doc(InboxDoc, conversationId))).items;
    if (draft.type === 'write') items.push({ id, mode: 'write', entry: value as JsonObject });
    else {
      const mode = draft.whenBusy === 'steer' ? 'steer' : 'followUp';
      const content = value as JsonRepresentation<UserInput>;
      const entry = draft.entry === undefined ? {} : { entry: pickInputEntry(draft.entry) };
      items.push({
        id,
        mode,
        content,
        ...entry,
        ...(draft.hiddenContext === undefined
          ? {}
          : {
              hiddenContext: copyJson(draft.hiddenContext, { omitUndefinedProperties: true }) as JsonRepresentation<
                typeof draft.hiddenContext
              >,
            }),
        ...(metadata === undefined ? {} : { metadata: copyJson(metadata) as JsonRepresentation<EntryMetadata> }),
        ...(draft.expectedRunId === undefined ? {} : { expectedRunId: draft.expectedRunId }),
        ...(mode === 'followUp' && draft.peerQueued ? { peerQueue: 'new' as const } : {}),
        ...(draft.placementGuard === undefined ? {} : { placementGuard: draft.placementGuard }),
        ...(draft.onAbort === 'keep' ? { onAbort: 'keep' as const } : {}),
      });
    }
    if (boundary === undefined) return { id, status: 'queued' };
    const { users, first } = await applyBoundary(tx, boundary, 'final', now);
    if (users.length > 0) await startRun(tx, conversationId, live, { inputs: users, first });
    return { id, status: draft.type === 'write' ? 'done' : users.at(-1) === id ? 'placed' : 'queued' };
  }
  if (draft.type === 'write') {
    if (isStale(boundary, draft.entry)) {
      const stale = { status: 'unanswered', reason: 'stale' } as const;
      return {
        id: (await tx.createSubmission({ ...fields, type: 'write', ...stale })).id,
        status: 'done',
      };
    }
    const entry = await tx.appendEntry(conversationId, draft.entry);
    const write = { ...fields, type: 'write', status: 'done', entry: entry.id } as const;
    return { id: (await tx.createSubmission(write)).id, status: 'done' };
  }
  if (draft.placementGuard !== undefined && queueModes.canPlaceInput?.(draft.placementGuard) !== true)
    throw new Error('Input placement authority was revoked.');
  const entry = await appendInput(tx, conversationId, draft.content, draft.entry, now, metadata, draft.hiddenContext);
  const input = { ...fields, type: 'input', status: 'placed', entry: entry.id } as const;
  const { id } = await tx.createSubmission(input);
  await startRun(tx, conversationId, live, { inputs: [id], first: entry.id });
  return { id, status: 'placed' };
}
