import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import { Check, Errors } from 'typebox/value';

import { FEEDBACK_NAMESPACE, FEEDBACK_TEXT } from '../../constants/feedback';
import { BlockerObjectiveSchema, FeedbackBlockerSchema, FeedbackParamsSchema } from '../../schemas/questionnaire';
import type { BlockerDecision, BlockerRecord } from '../blockerStore/type';
import { runFeedback } from '../feedbackSession';
import type { FeedbackNamespaceOptions } from './type';

/** What an assistant may read about a blocker. Session and request ids stay out. */
const blockerView = ({
  id,
  revision,
  blocker,
  escalation,
  questions,
  objective,
  createdAt,
  lastSend,
}: BlockerRecord) => ({
  id,
  revision,
  blocker,
  ...(escalation ? { escalation } : {}),
  ...(objective ? { objective } : {}),
  questions,
  createdAt,
  waitingFor: lastSend?.revision !== revision ? 'waiting' : lastSend.asked ? 'position' : 'owner',
});

export function createFeedbackNamespace(options: FeedbackNamespaceOptions): PoCodemodeNamespace {
  return {
    name: FEEDBACK_NAMESPACE,
    access: {
      caller: 'main',
      effect: 'session',
      members: { pending: { effect: 'read' }, blockers: { effect: 'read' } },
    },
    guide: 'codemode-how-to-user-feedback',
    summary:
      'Ask once and keep working. Headers max 16 characters, labels max 60. Feedback arrives later as a message. List pending questions or withdraw one you answered yourself. Never poll. An ordinary blocker has no deadline and follows the org chart until someone decides.',
    declarations: `interface FeedbackQuestion { question: string; header: string; options: { label: string; description: string; preview?: string }[]; multiSelect?: boolean }
interface FeedbackEscalation { taskId: number; dispatchKey: string; dormantSeatWorkspaceId: string; action: string; impact: string; evidenceRefs: string[]; expiresAt: number }
interface FeedbackBlocker { action: string; impact?: string; tried?: string[]; evidence?: string; decision: string }
interface BlockerObjective { ownerType: 'organization' | 'workspace' | 'position'; ownerId: string; objectiveId: string; revision: number }
type FeedbackReceipt = { id: string; expiresAt: number } | { id: string; route: 'manager' } | { id: string; revision: number; route: 'blocker'; waitingFor: 'owner' | 'position' | 'waiting' };
interface OpenBlocker { id: string; revision: number; blocker: FeedbackBlocker; escalation?: FeedbackEscalation; objective?: BlockerObjective; questions: FeedbackQuestion[]; createdAt: number; waitingFor: 'owner' | 'position' | 'waiting' }
interface FeedbackAnswer { questionIndex: number; kind: 'option' | 'custom' | 'multi'; answer?: string; selected?: string[]; notes?: string }
declare const feedback: {
  /** 1-4 questions, each with a header (max 16 characters) and 2-4 options. Labels max 60 characters; put details in description. Blocker strings max 300 characters, tried max 5 entries. Returns a receipt, not an answer. For dormant-seat guidance only, pass escalation with expiresAt (epoch ms) instead of expiresInMinutes. Never grants execution approval. Ordinary blockers never expire; updates changes an open blocker of yours and asks again. objective names what it holds up: key and revision from objectives.book(). The blocker ends when that objective does. */
  ask(params: { questions: FeedbackQuestion[]; expiresInMinutes?: number; escalation?: FeedbackEscalation; blocker?: FeedbackBlocker; objective?: BlockerObjective; updates?: string }): Promise<FeedbackReceipt & { text: string }>;
  pending(): Promise<{ id: string; revision: number; questions: FeedbackQuestion[]; escalation?: FeedbackEscalation; createdAt: number; expiresAt: number; lasting?: true }[]>;
  /** raised: open blockers of yours. waiting: blockers your position must decide now. */
  blockers(): Promise<{ raised: OpenBlocker[]; waiting: OpenBlocker[] }>;
  /** Decide a blocker from waiting, at the revision you read. This never authorizes the blocked action. */
  answer(id: string, revision: number, answers: FeedbackAnswer[]): Promise<{ text: string }>;
  decline(id: string, revision: number, reason: string): Promise<{ text: string }>;
  /** A blocker needs a reason. */
  withdraw(id: string, reason?: string): Promise<{ text: string }>;
};`,
    bind(run) {
      if (run.sessionId !== options.context.sessionId) throw new Error('Feedback belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const lifetime = options.signal ? AbortSignal.any([run.signal, options.signal]) : run.signal;
      const assertActive = () => {
        lifetime.throwIfAborted();
        options.assertActive?.();
        if (disposed) throw new Error('Feedback run is disposed.');
      };
      const assertId = (id: unknown): string => {
        if (typeof id !== 'string' || !id || id.length > 200) throw new Error('Invalid feedback id.');
        return id;
      };
      const decide = async (id: unknown, revision: unknown, decision: BlockerDecision) => {
        assertActive();
        if (run.caller !== 'main' || run.background)
          throw new Error('Only the main agent in a foreground call can decide a blocker.');
        const known = assertId(id);
        if (!Number.isSafeInteger(revision)) throw new Error('Pass the revision you read from blockers().');
        await runFeedback(options.invocation, lifetime, () =>
          options.session.decide(known, revision as number, decision),
        );
        return { text: `Blocker ${known} ${decision.state}. ${FEEDBACK_TEXT.blockerNoAuthority}` };
      };
      return {
        async ask(params: unknown) {
          assertActive();
          if (run.caller !== 'main' || run.background)
            throw new Error('Only the main agent in a foreground call can ask for feedback.');
          if (options.context.selection.state?.mode?.includes(PO_VOICE_AUTO_MODE_ID))
            throw new Error('Feedback ask is unavailable during autonomous Voice.');
          const { blocker, objective, updates, ...rest } = (params ?? {}) as {
            blocker?: unknown;
            objective?: unknown;
            updates?: unknown;
          };
          if (!Check(FeedbackParamsSchema, rest)) {
            const issues = Errors(FeedbackParamsSchema, rest)
              .slice(0, 4)
              .map(({ instancePath, message }) => {
                const hint = instancePath.endsWith('/label') ? ' Move details to description.' : '';
                return `${instancePath || 'params'}: ${message}.${hint}`;
              });
            throw new Error(`Invalid feedback question parameters. ${issues.join(' ')}`);
          }
          if (blocker !== undefined && !Check(FeedbackBlockerSchema, blocker))
            throw new Error(
              'Invalid feedback blocker: action and decision are required, each field at most 300 characters, tried at most 5 items.',
            );
          if (blocker === undefined && updates !== undefined) throw new Error('updates needs a blocker.');
          if (blocker === undefined && objective !== undefined) throw new Error('objective needs a blocker.');
          if (objective !== undefined && !Check(BlockerObjectiveSchema, objective))
            throw new Error(
              'Invalid objective: pass ownerType, ownerId, objectiveId and revision from objectives.book().',
            );
          const requestId = run.toolCallId ?? `codemode-${crypto.randomUUID()}`;
          if (blocker !== undefined) {
            if (rest.expiresInMinutes !== undefined)
              throw new Error('A blocker has no deadline. Remove expiresInMinutes, or ask a plain question.');
            // One script may raise several blockers, so the blocked action is part of the request.
            const { questions } = rest;
            const request = {
              blocker,
              questions,
              ...(rest.escalation ? { escalation: rest.escalation } : {}),
              ...(objective === undefined ? {} : { objective }),
              ...(updates === undefined ? {} : { updates: assertId(updates) }),
            };
            const raised = await runFeedback(options.invocation, lifetime, (signal) =>
              options.session.raise(JSON.stringify([requestId, blocker.action]), request, signal),
            );
            const sent = FEEDBACK_TEXT.blockerSent[raised.waitingFor].replace('{id}', raised.id);
            return {
              ...raised,
              text: `${sent} ${rest.escalation ? FEEDBACK_TEXT.blockerNoAuthority : FEEDBACK_TEXT.blockerKept}`,
            };
          }
          const receipt = await runFeedback(options.invocation, lifetime, (signal) =>
            options.session.ask(requestId, rest, signal),
          );
          return {
            ...receipt,
            text: ('route' in receipt ? FEEDBACK_TEXT.manager : FEEDBACK_TEXT.asked).replace('{id}', receipt.id),
          };
        },
        async pending() {
          assertActive();
          return structuredClone(await runFeedback(options.invocation, lifetime, () => options.session.cards()));
        },
        async blockers() {
          assertActive();
          return runFeedback(options.invocation, lifetime, async () => ({
            raised: structuredClone((await options.session.raised()).map(blockerView)),
            waiting: structuredClone((await options.session.waiting()).map(blockerView)),
          }));
        },
        answer: (id: unknown, revision: unknown, answers: unknown) =>
          decide(id, revision, { state: 'answered', answers }),
        async decline(id: unknown, revision: unknown, reason: unknown) {
          if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000)
            throw new Error('Say why you decline, in at most 1000 characters.');
          return decide(id, revision, { state: 'declined', reason });
        },
        async withdraw(id: unknown, reason?: unknown) {
          assertActive();
          if (run.caller !== 'main') throw new Error('Only the main agent can withdraw feedback.');
          const known = assertId(id);
          if (reason !== undefined && (typeof reason !== 'string' || reason.length > 1000))
            throw new Error('A withdrawal reason is text of at most 1000 characters.');
          return {
            text: await runFeedback(options.invocation, lifetime, () => options.session.withdraw(known, reason)),
          };
        },
      };
    },
  };
}
