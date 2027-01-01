import { PO_FEEDBACK_REF_KIND } from '@agimon-ai/po-core/notification';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FEEDBACK_OUTCOME_MESSAGE_TYPE } from '@agimon-ai/po-core/userFeedback';
import { Cause, Effect, Exit } from 'effect';

import { FEEDBACK_TEXT } from '../../constants/feedback';
import { FeedbackInputError, FeedbackOperationFailed } from '../../dataTypes/feedbackErrors';
import type { FeedbackSession, FeedbackSessionOptions } from './type';

export function createFeedbackSession(options: FeedbackSessionOptions): FeedbackSession {
  const { root, sessionId } = options;
  let detach: (() => void) | undefined;
  let disposed = false;
  /** The card is durable. Notification failure or caller cancellation never withdraws it. */
  const notify = (id: string) => {
    const t = (key: string, fallback: string) => options.translate?.(key, fallback) ?? fallback;
    void Promise.resolve()
      .then(() =>
        options.notify?.({
          title: t('userFeedback.notice.title', 'Feedback requested'),
          body: t('userFeedback.notice.body', 'User Feedback has a question for you.'),
          localization: {
            title: { key: 'userFeedback.notice.title', fallback: 'Feedback requested' },
            body: { key: 'userFeedback.notice.body', fallback: 'User Feedback has a question for you.' },
          },
          level: 'info',
          attention: true,
          ref: { kind: PO_FEEDBACK_REF_KIND, id },
        }),
      )
      .catch((error: unknown) => options.onError(error));
  };
  const desk = () => {
    if (disposed) throw new Error('Feedback session is closed.');
    // Probe with 'in': a private feedback loan refuses to read members it does not lend.
    const blockers = 'blockers' in root ? root.blockers : undefined;
    if (!blockers) throw new FeedbackInputError({ message: FEEDBACK_TEXT.blockerUnavailable });
    return blockers;
  };
  return {
    start() {
      if (disposed || detach) return;
      const complete = 'bindCompletion' in options.session ? options.session.bindCompletion?.() : undefined;
      detach = root.attach(
        sessionId,
        async (record, text) => {
          if (disposed) throw new Error('Feedback session is closed.');
          const message = {
            type: PO_FEEDBACK_OUTCOME_MESSAGE_TYPE,
            text,
            details: { feedbackId: record.id, state: record.state },
          };
          const requestId = `feedback:${record.id}:${record.state}`;
          if (complete) return complete(message, requestId);
          if (!options.session.admitMessage) throw new Error('This session cannot receive feedback.');
          await options.session.admitMessage(message, 'steer', requestId);
        },
        'onAdmissionReady' in options.session ? options.session.onAdmissionReady?.bind(options.session) : undefined,
      );
    },
    async ask(toolCallId, params, signal) {
      signal?.throwIfAborted();
      if (disposed) throw new Error('Feedback session is closed.');
      // Only an unsent question falls back to a card. A failed acknowledgement may already have reached the manager.
      // A dormant-seat escalation needs a durable, revision-bound decision, not an ephemeral manager reply.
      const manager = params.escalation
        ? undefined
        : await options.askManager?.(
            `Manager feedback requested. Answer each question by label or explain your recommendation. This is guidance, not owner approval.\n${JSON.stringify(params.questions)}`,
            signal ?? new AbortController().signal,
          );
      if (manager) return { id: manager.requestId, route: 'manager' };
      signal?.throwIfAborted();
      if (disposed) throw new Error('Feedback session is closed.');
      const receipt = await root.ask(sessionId, toolCallId, params);
      notify(receipt.id);
      return receipt;
    },
    async raise(requestId, request, signal) {
      signal?.throwIfAborted();
      const { id, revision, lastSend } = await desk().raise(sessionId, requestId, request);
      const sent = lastSend?.revision === revision;
      const waitingFor = !sent ? 'waiting' : lastSend.asked ? 'position' : 'owner';
      if (waitingFor === 'owner') notify(id);
      return { id, revision, route: 'blocker', waitingFor };
    },
    raised: async () => desk().raisedBy(sessionId),
    waiting: async () => desk().waitingFor(sessionId),
    decide: async (id, revision, decision) => desk().decide({ sessionId }, id, revision, decision),
    cards: () => root.cards(sessionId),
    answer: (id, revision, answers, owner) => root.answer(sessionId, id, revision, answers, owner),
    decline: (id, revision, owner) => root.decline(sessionId, id, revision, owner),
    dismiss: (id, revision) => root.dismiss(sessionId, id, revision),
    async withdraw(id, reason) {
      const blockers = 'blockers' in root ? root.blockers : undefined;
      if (!(await blockers?.get(id))) return root.withdraw(sessionId, id);
      await blockers?.withdraw(sessionId, id, reason ?? '');
      return FEEDBACK_TEXT.blockerWithdrawn.replace('{id}', id);
    },
    onChanged: (listener) =>
      root.onChanged((changed) => {
        if (changed === sessionId) listener();
      }),
    dispose() {
      disposed = true;
      detach?.();
      detach = undefined;
    },
  };
}

/** Adapt caller cancellation at a mounted Promise boundary without replaying an interrupted write. */
export async function runFeedback<A>(
  invocation: typeof PoInvocation.Service | undefined,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<A>,
): Promise<A> {
  signal?.throwIfAborted();
  const program = Effect.tryPromise({
    try: work,
    catch: (cause) => new FeedbackOperationFailed({ cause }),
  });
  return runFeedbackEffect(program, invocation, signal);
}

/** Standalone Promise callers have no mounted plugin lifetime. */
export const standaloneFeedback: typeof PoInvocation.Service = { runExit: Effect.runPromiseExit };
export async function runFeedbackEffect<A, E>(
  program: Effect.Effect<A, E>,
  invocation: typeof PoInvocation.Service = standaloneFeedback,
  signal?: AbortSignal,
): Promise<A> {
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  signal?.throwIfAborted();
  const error = Cause.squash(exit.cause);
  throw error instanceof FeedbackOperationFailed ? error.cause : error;
}
