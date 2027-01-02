import { PO_IDLE_FEEDBACK_REQUEST_PREFIX } from '@agimon-ai/po-core/userFeedback';
import { Effect, Exit, Fiber, Scope, Semaphore } from 'effect';

import { FEEDBACK_NEVER_EXPIRES, FEEDBACK_TEXT, FEEDBACK_TOOL_CALL_ID } from '../../constants/feedback';
import { FeedbackInputError, FeedbackOperationFailed } from '../../dataTypes/feedbackErrors';
import type { FeedbackCardWire } from '../../types/feedbackActivity';
import { blockerOutcome, blockerQuestions, decisionQuestions } from '../blockerDesk/render';
import type { BlockerDecision, BlockerRecord } from '../blockerStore/type';
import { runFeedbackEffect } from '../feedbackSession';
import type { FeedbackRecord } from '../feedbackStore/type';
import { buildQuestionnaireResponse } from '../responseService';
import type { FeedbackOutcome, FeedbackRoot, FeedbackRootOptions } from './type';

function feedbackOrigin(toolCallId: string): Pick<FeedbackCardWire, 'origin' | 'toolCallId'> {
  if (toolCallId.startsWith(PO_IDLE_FEEDBACK_REQUEST_PREFIX)) return { origin: 'idle' };
  return FEEDBACK_TOOL_CALL_ID.test(toolCallId) ? { origin: 'tool-candidate', toolCallId } : { origin: 'unanchored' };
}

function text(template: string, record: Pick<FeedbackRecord, 'id' | 'state'>): string {
  return template.replace('{id}', record.id).replace('{state}', record.state);
}
function outcome(record: FeedbackRecord): string {
  const idle = record.toolCallId.startsWith(PO_IDLE_FEEDBACK_REQUEST_PREFIX);
  // Answers already quote each question; declines and expiries name them so the agent knows what was left unanswered.
  const lines =
    record.state === 'answered'
      ? [
          `${text(FEEDBACK_TEXT.answeredPrefix, record)} ${buildQuestionnaireResponse(
            { answers: record.result ?? [], cancelled: false },
            { questions: record.questions },
          )
            .content.map((part) => part.text)
            .join('\n')}`,
        ]
      : [
          text(
            record.state === 'declined'
              ? FEEDBACK_TEXT.declined
              : idle || record.escalation
                ? FEEDBACK_TEXT.expiredIdle
                : FEEDBACK_TEXT.expired,
            record,
          ),
          FEEDBACK_TEXT.questions.replace(
            '{questions}',
            record.questions.map((question) => `"${question.question}"`).join(', '),
          ),
        ];
  if (record.escalation) lines.push(FEEDBACK_TEXT.blockerNoAuthority);
  if (idle)
    lines.push(
      FEEDBACK_TEXT.idleAnchor.replace('{anchor}', record.toolCallId.slice(PO_IDLE_FEEDBACK_REQUEST_PREFIX.length)),
    );
  return lines.join('\n');
}

const LEGACY_DELIVERY_RETRIES = 2;

/** No waiters: a session lends only its outcome delivery callback. */
export async function createFeedbackRoot(options: FeedbackRootOptions): Promise<FeedbackRoot> {
  const { store, blockers } = options;
  const run = <A, E>(program: Effect.Effect<A, E>) => runFeedbackEffect(program, options.lifetime);
  const now = options.now ?? Date.now;
  // The session owns the callback. A missed detach must not keep its entire host alive.
  const voice = new Map<string, WeakRef<() => boolean>>();
  const expiredVoice = new FinalizationRegistry<string>((sessionId) => {
    if (!voice.get(sessionId)?.deref()) voice.delete(sessionId);
  });
  type Attachment = {
    deliver: Parameters<FeedbackRoot['attach']>[1];
    ready: boolean;
    scoped: boolean;
    unsubscribe?: () => void;
  };
  const bindings = new Map<string, Attachment>();
  const queues = new Map<string, { dirty: boolean }>();
  const committed = new Set<string>();
  const waiting = new Map<string, 'discovery' | 'reading'>();
  const waking = new Set<string>();
  let previousOwed = new Set<string>();
  const listeners = new Set<(sessionId: string) => void>();
  const held = new Set<string>();
  const scope = Scope.makeUnsafe();
  const serial = Semaphore.makeUnsafe(1);
  let disposed = false;
  let timer: Fiber.Fiber<void> | undefined;
  let deadline: number | undefined;
  let published = new Map<string, string>();
  const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));
  const attempt = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (error) => new FeedbackOperationFailed({ cause: toError(error) }) });
  const report = (error: Error) => Effect.sync(() => options.onError(error));
  const reportFailure = (error: FeedbackOperationFailed) => report(toError(error.cause));
  await store.cleanup();
  // Synchronous wake placement must never observe a half-written decision or an incomplete refresh.
  type Wait = { id: string; revision: number; sessionId: string; deadline: number | null; taskId?: number };
  const generation = crypto.randomUUID();
  const linked = new Map<string, number>();
  for (const record of await store.pending()) if (record.escalation) linked.set(record.id, record.escalation.taskId);
  let activeWaits: Wait[] | undefined;
  let blockerWaits: Wait[] = [];
  let blockerRevision: number | undefined;
  let writes = 0;
  let writeRevision = 0;
  const mutate = async <T>(work: () => Promise<T>) => {
    writes++;
    try {
      return await work();
    } finally {
      writes--;
      writeRevision++;
      activeWaits = undefined;
    }
  };
  let blockerCards = new Map<string, string>();
  let blockersOwed = new Set<string>();
  let blockersDirty = false;
  let blockersReading: Promise<void> | undefined;
  /** Outcomes this session must hear now. A replaced holder hears nothing more about its former position. */
  const owedBlockers = async (sessionId: string) =>
    (await blockers?.undelivered())?.filter((record) => blockers?.receiver(record) === sessionId) ?? [];
  const cardSession = (record: BlockerRecord) => blockers?.receiver(record) ?? record.sessionId;
  const drain = (sessionId: string) => {
    if (disposed || !bindings.get(sessionId)?.ready) return;
    const current = queues.get(sessionId);
    if (current) {
      current.dirty = true;
      return;
    }
    const queue = { dirty: true };
    queues.set(sessionId, queue);
    const deliver = Effect.gen(function* () {
      const binding = bindings.get(sessionId);
      if (!binding?.ready) return;
      const owed: { record: FeedbackOutcome; message: string; blocker?: BlockerRecord }[] = [
        ...(yield* attempt(() => store.owed(sessionId))).map((record) => ({ record, message: outcome(record) })),
        ...(yield* attempt(() => owedBlockers(sessionId))).map((record) => ({
          record,
          message: blockerOutcome(record, (positionId) => blockers?.titleOf(positionId)),
          blocker: record,
        })),
      ];
      for (const { record, message, blocker } of owed) {
        if (bindings.get(sessionId) !== binding) return;
        const meta = { requestId: `feedback:${record.id}:${record.state}`, held: held.has(record.id) };
        // Only admission and its acknowledgment must finish together. Stop FIFO at the first failure.
        const admit = attempt(async () => {
          if (bindings.get(sessionId) !== binding || committed.has(record.id)) return;
          // The holder may have changed while an earlier outcome was admitted.
          if (blocker && blockers?.receiver(blocker) !== sessionId) return;
          await binding.deliver(record, message, meta);
          committed.add(record.id);
        });
        yield* Effect.gen(function* () {
          yield* binding.scoped
            ? admit
            : admit.pipe(
                Effect.retry({
                  times: LEGACY_DELIVERY_RETRIES,
                  while: () => !disposed && bindings.get(sessionId) === binding,
                }),
              );
          if (!committed.has(record.id)) return;
          yield* attempt(async () => (blocker ? blockers?.delivered(record.id) : store.delivered(record.id))).pipe(
            Effect.retry({ times: 1 }),
          );
          committed.delete(record.id);
          held.delete(record.id);
        }).pipe(Effect.uninterruptible);
      }
    }).pipe(
      Effect.catch((error) => {
        const cause = toError(error.cause);
        return report(new Error(`Feedback pending for ${sessionId}: ${cause.message}`, { cause }));
      }),
    );
    const worker = Effect.gen(function* () {
      while (queue.dirty && !disposed) {
        queue.dirty = false;
        yield* deliver;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          queues.delete(sessionId);
          if (queue.dirty) drain(sessionId);
        }),
      ),
    );
    void run(Effect.forkIn(worker, scope, { startImmediately: true })).catch((error: unknown) =>
      options.onError(error),
    );
  };
  const wake = (sessionId: string, ids: string[]) => {
    const { sessions, lifecycle } = options;
    if (disposed || bindings.has(sessionId) || sessions?.isLive(sessionId) || waking.has(sessionId)) return;
    waiting.delete(sessionId);
    if (lifecycle?.holdState) {
      for (const id of ids) held.add(id);
      return attempt(async () => lifecycle.holdState?.(sessionId)).pipe(Effect.catch(reportFailure));
    }
    if (!sessions?.dormant?.().some((entry) => entry.sessionId === sessionId)) {
      if (sessions?.onSessionAvailable) waiting.set(sessionId, 'discovery');
      return;
    }
    waking.add(sessionId);
    return attempt(async () => {
      const result = await sessions.revive?.(sessionId, { automatic: true });
      if (result === 'paused' || result === 'not_found')
        throw new Error(`Feedback pending for ${sessionId}: automatic revival ${result}.`);
    }).pipe(Effect.catch(reportFailure), Effect.ensuring(Effect.sync(() => waking.delete(sessionId))));
  };
  const recover = (sessionId: string) => {
    if (disposed || waiting.get(sessionId) !== 'discovery') return;
    waiting.set(sessionId, 'reading');
    const recovery = Effect.gen(function* () {
      const records = yield* attempt(() => store.owed(sessionId));
      // An intervening attach owns delivery now, even if it already detached.
      if (!waiting.delete(sessionId)) return;
      const ids = [
        ...records.filter(({ state }) => state === 'answered' || state === 'declined'),
        ...(yield* attempt(() => owedBlockers(sessionId))),
      ].map(({ id }) => id);
      if (!ids.length) return;
      const request = wake(sessionId, ids);
      if (request) yield* request;
    }).pipe(
      Effect.catch((error) => {
        if (waiting.get(sessionId) === 'reading') waiting.set(sessionId, 'discovery');
        return reportFailure(error);
      }),
    );
    void run(Effect.forkIn(recovery, scope, { startImmediately: true })).catch((error: unknown) =>
      options.onError(error),
    );
  };
  const refresh = (startup = false): Effect.Effect<void, FeedbackOperationFailed> =>
    serial.withPermits(1)(
      Effect.gen(function* () {
        if (disposed) return;
        activeWaits = undefined;
        const revision = writeRevision;
        const rows = yield* attempt(() => store.active());
        if (revision === writeRevision)
          activeWaits = rows
            .filter((row) => row.deadline !== null)
            .map((row) => ({ ...row, taskId: linked.get(row.id) }));
        for (const row of rows) if (row.deadline === null) linked.delete(row.id);
        if (disposed) return;
        const groups = new Map<string, [string, number][]>();
        const owed = new Set<string>();
        const ids = new Set<string>();
        let earliest: number | undefined;
        for (const row of rows) {
          const group = groups.get(row.sessionId) ?? [];
          group.push([row.id, row.revision]);
          groups.set(row.sessionId, group);
          if (row.deadline === null) {
            ids.add(row.id);
            if (!previousOwed.has(row.id)) owed.add(row.sessionId);
          } else earliest = Math.min(earliest ?? Infinity, row.deadline);
        }
        const snapshots = new Map<string, string>();
        for (const sessionId of new Set([...published.keys(), ...groups.keys()])) {
          const group = groups.get(sessionId);
          const signature = group && JSON.stringify(group);
          if (signature) snapshots.set(sessionId, signature);
          if (published.get(sessionId) !== signature) for (const listener of listeners) listener(sessionId);
          if (owed.has(sessionId)) drain(sessionId);
        }
        previousOwed = ids;
        published = snapshots;
        if (startup) for (const id of owed) waiting.set(id, 'discovery');
        if (earliest === deadline) return;
        if (timer) yield* Fiber.interrupt(timer);
        deadline = earliest;
        timer = undefined;
        if (earliest !== undefined) {
          const wait = Math.min(2_147_483_647, Math.max(1, earliest - now()));
          timer = yield* Effect.forkIn(
            Effect.gen(function* () {
              yield* Effect.sleep(wait);
              timer = undefined;
              deadline = undefined;
              yield* refresh().pipe(Effect.catch(reportFailure));
            }),
            scope,
            { startImmediately: true },
          );
        }
      }),
    );
  const publish = () => run(refresh().pipe(Effect.catch(reportFailure)));
  const refused = Effect.fnUntraced(function* (sessionId: string, id: string) {
    const record = yield* attempt(() => store.get(id));
    return yield* Effect.fail(
      new FeedbackOperationFailed({
        cause: new Error(
          record?.sessionId === sessionId
            ? text(FEEDBACK_TEXT.notPending, record)
            : FEEDBACK_TEXT.notFound.replace('{id}', id),
        ),
      }),
    );
  });
  const decide = Effect.fnUntraced(function* (
    sessionId: string,
    id: string,
    revision: number,
    state: 'answered' | 'declined' | 'withdrawn',
    answers?: unknown,
    owner?: boolean,
  ) {
    const transition: Effect.Effect<FeedbackRecord | undefined, FeedbackOperationFailed> =
      revision === undefined
        ? Effect.succeed(undefined)
        : attempt(() => mutate(() => store.transition(sessionId, id, state, revision, answers)));
    const next = yield* transition.pipe(Effect.ensuring(refresh().pipe(Effect.catch(reportFailure))));
    if (!next) return yield* refused(sessionId, id);
    if (owner) options.onIntervention?.('clarify', id);
    // Only a person's answer or decline wakes a dormant session.
    if (state === 'withdrawn') return;
    const request = wake(sessionId, [id]);
    if (request) yield* request;
  });
  const withdrawPending = async (sessionId: string, id: string) => {
    const next = await mutate(() => store.transition(sessionId, id, 'withdrawn'));
    await run(refresh());
    return next;
  };
  /** One pass per burst. Tells sessions whose cards changed, and brings each new outcome to whoever speaks for it now. */
  const readBlockers = async (desk: NonNullable<typeof blockers>) => {
    const groups = new Map<string, [string, number][]>();
    blockerRevision = undefined;
    const revision = desk.revision;
    const open = await desk.open();
    blockerWaits = open.map((record) => ({
      sessionId: cardSession(record),
      id: record.id,
      revision: record.revision,
      deadline: record.escalation?.expiresAt ?? null,
      taskId: record.escalation?.taskId,
    }));
    blockerRevision = revision;
    for (const record of open) {
      if (record.lastSend?.revision !== record.revision || record.lastSend.asked) continue;
      const sessionId = cardSession(record);
      groups.set(sessionId, [...(groups.get(sessionId) ?? []), [record.id, record.revision]]);
    }
    const next = new Map([...groups].map(([sessionId, group]) => [sessionId, JSON.stringify(group)]));
    const before = blockerCards;
    blockerCards = next;
    for (const sessionId of new Set([...before.keys(), ...next.keys()]))
      if (before.get(sessionId) !== next.get(sessionId)) for (const listener of listeners) listener(sessionId);
    const owed = new Set<string>();
    const fresh = new Map<string, string[]>();
    for (const record of await desk.undelivered()) {
      const sessionId = desk.receiver(record);
      if (sessionId === undefined) continue;
      const key = JSON.stringify([record.id, sessionId]);
      owed.add(key);
      if (!blockersOwed.has(key)) fresh.set(sessionId, [...(fresh.get(sessionId) ?? []), record.id]);
    }
    blockersOwed = owed;
    for (const [sessionId, ids] of fresh) {
      drain(sessionId);
      const request = wake(sessionId, ids);
      if (request) await run(request);
    }
  };
  // Followers can detach at admission close, before the database finalizer disposes this root.
  const stopped = () => disposed || options.lifetime?.background?.signal.aborted;
  const refreshBlockers = (): Promise<void> => {
    if (!blockers || stopped()) return Promise.resolve();
    blockersDirty = true;
    blockersReading ??= (async () => {
      while (blockersDirty && !stopped()) {
        blockersDirty = false;
        await readBlockers(blockers);
      }
    })()
      .catch((error: unknown) => {
        if (!stopped()) options.onError(error);
      })
      .finally(() => {
        blockersReading = undefined;
        if (blockersDirty) void refreshBlockers();
      });
    return blockersReading;
  };
  /** Returns false when the id is not a blocker. */
  const decideBlocker = async (
    sessionId: string,
    id: string,
    revision: number,
    owner: boolean | undefined,
    decision: BlockerDecision,
  ) => {
    const record = await blockers?.get(id);
    if (!blockers || !record) return false;
    if (cardSession(record) !== sessionId)
      throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerNotFound.replace('{id}', id) });
    if (!owner) throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerOwnerOnly });
    await blockers.decide('owner', id, revision, decision);
    options.onIntervention?.('unblock', JSON.stringify([id, revision]));
    await refreshBlockers();
    return true;
  };
  await run(refresh(true));
  const stopBlockers = blockers?.onChanged(() => void refreshBlockers());
  await refreshBlockers();
  const unsubscribe = options.sessions?.onSessionAvailable?.(recover);
  for (const { sessionId } of options.sessions?.dormant?.() ?? []) recover(sessionId);
  return {
    ...(blockers ? { blockers } : {}),
    readWait(sessionId) {
      if (
        disposed ||
        writes ||
        !activeWaits ||
        blockersReading ||
        blockers?.writing ||
        blockerRevision !== blockers?.revision
      )
        return undefined;
      const waits = [...activeWaits, ...blockerWaits].filter((row) => row.sessionId === sessionId);
      if (waits.some((row) => row.deadline !== null && row.deadline <= now())) return undefined;
      const revision = JSON.stringify([
        generation,
        writeRevision,
        blockerRevision,
        ...waits.map((row) => [row.id, row.revision]),
      ]);
      const pendingIds = waits.map((row) => row.id);
      if (waits.some((row) => row.taskId === undefined)) return { revision, pendingIds };
      return { revision, pendingIds, blockedTaskIds: [...new Set(waits.map((row) => String(row.taskId)))] };
    },
    async ask(sessionId, toolCallId, params) {
      if (disposed) throw new Error('Feedback is closed.');
      // An explicit question supersedes idle-check cards in the same commit, so no snapshot is ever empty between them.
      const record = await mutate(() =>
        store.insert(sessionId, toolCallId, params, {
          replaceIdle: !toolCallId.startsWith(PO_IDLE_FEEDBACK_REQUEST_PREFIX),
        }),
      );
      if (record.escalation) linked.set(record.id, record.escalation.taskId);
      // Once the insert commits, return its receipt even if publishing the change fails. Refresh logs the failure.
      await publish();
      return { id: record.id, expiresAt: record.expiresAt };
    },
    async saveIdle(sessionId, requestId, params) {
      if (disposed) throw new Error('Feedback is closed.');
      const record = await mutate(() => store.insertIfNoPending(sessionId, requestId, params));
      if (record?.escalation) linked.set(record.id, record.escalation.taskId);
      await publish();
      return record ? { id: record.id, expiresAt: record.expiresAt } : undefined;
    },
    trackVoice(sessionId, active) {
      const registration = new WeakRef(active);
      voice.set(sessionId, registration);
      expiredVoice.register(active, sessionId, registration);
      return () => {
        expiredVoice.unregister(registration);
        if (voice.get(sessionId) === registration) voice.delete(sessionId);
      };
    },
    voiceActive: (sessionId) => voice.get(sessionId)?.deref()?.() === true,
    async cards(sessionId, page) {
      const lasting = ((await blockers?.forOwner()) ?? []).filter(
        (record) => sessionId === undefined || cardSession(record) === sessionId,
      );
      const first = page ? lasting.slice(page.offset, page.offset + page.limit) : lasting;
      // Blockers fill the first pages, then questions continue where they stop.
      const rest = page && {
        offset: Math.max(0, page.offset - lasting.length),
        limit: page.limit - first.length,
      };
      const records = rest?.limit === 0 ? [] : await store.pending(sessionId, rest);
      // A read can expire a row. Refresh also schedules live expiry delivery without waking anyone.
      await publish();
      const scopes = new Map(options.sessions?.scopes?.().map((entry) => [entry.sessionId, entry]));
      const dormant = new Map(
        options.sessions?.dormant?.().map((entry) => [entry.sessionId, entry.assistantLabel ?? entry.name]),
      );
      const names = (id: string) => {
        const scope = scopes.get(id);
        const sessionName = scope?.assistantLabel ?? scope?.name ?? dormant.get(id);
        const workspaceName = (scope?.sessionContext?.workspaceRoot ?? scope?.cwd)
          ?.split(/[\\/]/)
          .filter(Boolean)
          .pop();
        return {
          ...(sessionName ? { sessionName: sessionName.slice(0, 200) } : {}),
          ...(workspaceName ? { workspaceName: workspaceName.slice(0, 200) } : {}),
        };
      };
      return [
        ...first.map((record) => {
          const owner = cardSession(record);
          return {
            id: record.id,
            sessionId: owner,
            revision: record.revision,
            origin: 'unanchored' as const,
            questions: blockerQuestions(record),
            createdAt: record.createdAt,
            ...(record.escalation
              ? { escalation: record.escalation, expiresAt: record.escalation.expiresAt }
              : { expiresAt: FEEDBACK_NEVER_EXPIRES, lasting: true as const }),
            ...names(owner),
          };
        }),
        ...records.map((record) => ({
          id: record.id,
          sessionId: record.sessionId,
          revision: record.revision,
          ...feedbackOrigin(record.toolCallId),
          ...(record.escalation ? { escalation: record.escalation } : {}),
          questions: decisionQuestions(record.questions, record.escalation),
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          ...names(record.sessionId),
        })),
      ];
    },
    async answer(sessionId, id, revision, answers, owner) {
      if (await decideBlocker(sessionId, id, revision, owner, { state: 'answered', answers })) return;
      return run(decide(sessionId, id, revision, 'answered', answers, owner));
    },
    async decline(sessionId, id, revision, owner) {
      if (await decideBlocker(sessionId, id, revision, owner, { state: 'declined' })) return;
      return run(decide(sessionId, id, revision, 'declined', undefined, owner));
    },
    async dismiss(sessionId, id, revision) {
      if (await blockers?.get(id)) throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerDismiss });
      return run(decide(sessionId, id, revision, 'withdrawn'));
    },
    async withdrawIdle(sessionId) {
      await mutate(() => store.withdrawIdle(sessionId));
      await run(refresh());
    },
    withdrawPending,
    async withdraw(sessionId, id) {
      const next = await withdrawPending(sessionId, id);
      if (!next) return run(refused(sessionId, id));
      return text(FEEDBACK_TEXT.withdrawn, next);
    },
    attach(sessionId, binding, onAdmissionReady) {
      if (disposed) return () => undefined;
      waiting.delete(sessionId);
      bindings.get(sessionId)?.unsubscribe?.();
      const attachment: Attachment = {
        deliver: binding,
        ready: !onAdmissionReady,
        scoped: !!onAdmissionReady,
      };
      bindings.set(sessionId, attachment);
      attachment.unsubscribe = onAdmissionReady?.(() => {
        if (bindings.get(sessionId) !== attachment) return;
        attachment.ready = true;
        drain(sessionId);
      });
      if (!onAdmissionReady) drain(sessionId);
      return () => {
        if (bindings.get(sessionId) !== attachment) return;
        bindings.delete(sessionId);
        attachment.unsubscribe?.();
      };
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      stopBlockers?.();
      await blockersReading;
      for (const binding of bindings.values()) binding.unsubscribe?.();
      voice.clear();
      bindings.clear();
      listeners.clear();
      await run(Scope.close(scope, Exit.void));
      await run(serial.withPermits(1)(Effect.void));
    },
  };
}
