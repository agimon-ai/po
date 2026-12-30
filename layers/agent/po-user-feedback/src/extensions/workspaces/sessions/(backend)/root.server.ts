import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { defineRoot, PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_MANAGER_FEEDBACK_CONTRACT, PO_USER_FEEDBACK_CONTRACT } from '@agimon-ai/po-core/userFeedback';
import { PO_VOICE_AUTO_MODE_ID } from '@agimon-ai/po-core/voiceTools';
import { Effect } from 'effect';
import { Check } from 'typebox/value';

import hostRoot from '../../../(backend)/root.server';
import { FEEDBACK_WITHDRAW_TOOL_NAME } from '../../../../constants/feedback';
import { ASK_USER_QUESTION_TOOL_NAME } from '../../../../constants/tool';
import { QuestionParamsSchema } from '../../../../schemas/questionnaire';
import { createFeedbackNamespace } from '../../../../services/feedbackNamespace';
import { FEEDBACK_ROOT_SERVICE, type FeedbackRoot } from '../../../../services/feedbackRoot/type';
import { createFeedbackSession } from '../../../../services/feedbackSession';
import type { FeedbackSession } from '../../../../services/feedbackSession/type';
import { QuestionnaireCoordinator } from '../../../../services/questionnaireCoordinator';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

type FeedbackTranslate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

interface UserFeedbackServerScope {
  voiceActive(): boolean;
  readonly coordinator: QuestionnaireCoordinator;
  /** The durable feedback session while the host's feedback root is bound. */
  current(): FeedbackSession | undefined;
  readonly translate: FeedbackTranslate;
}

export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const invocation = yield* PoInvocation;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const coordinator = new QuestionnaireCoordinator(invocation);
    // Read at use time: language packs may bind after this session mounts.
    const translate: FeedbackTranslate = (key, fallback, vars) =>
      scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
      formatMessage(fallback, vars);
    const voiceActive = () => agent.context.selection.state?.mode?.includes(PO_VOICE_AUTO_MODE_ID) === true;
    let session: FeedbackSession | undefined;
    // Attachments settle asynchronously; each cleanup chains after the attach it undoes.
    let settled: Promise<void> = Promise.resolve();
    const report = (error: unknown) => host.context.onNotice(`Feedback: ${String(error)}`);

    const attach = (queue: FeedbackRoot): (() => void) | undefined => {
      const sessionId = host.context.sessionId ?? agent.context.sessionId;
      if (!sessionId) return undefined;
      const created = createFeedbackSession({
        root: queue,
        sessionId,
        session: agent.context.session,
        askManager: async (text, signal) => scope.resolve(PO_MANAGER_FEEDBACK_CONTRACT)?.ask(text, signal),
        notify: (request) => agent.context.client.notify(request),
        onError: report,
        translate: (key, fallback) => translate(key, fallback),
      });
      const stopVoice = 'trackVoice' in queue ? queue.trackVoice?.(sessionId, voiceActive) : undefined;
      session = created;
      const stopNamespace = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const binding = new AbortController();
        const registration = codemode.register(
          '@agimon-ai/po-user-feedback',
          createFeedbackNamespace({
            get context() {
              return agent.context;
            },
            session: created,
            signal: binding.signal,
            assertActive: () => agent.assertActive('@agimon-ai/po-user-feedback'),
            invocation,
          }),
        );
        try {
          const restriction = agent.registerToolRestriction({
            excludedTools: [ASK_USER_QUESTION_TOOL_NAME, FEEDBACK_WITHDRAW_TOOL_NAME],
          });
          return () => {
            binding.abort();
            try {
              restriction.dispose();
            } finally {
              registration.dispose();
            }
          };
        } catch (error) {
          binding.abort();
          registration.dispose();
          throw error;
        }
      });
      let disposed = false;
      // A private feedback loan can deliver outcomes but cannot save or withdraw cards for its session. Probe with `in`
      // so a fail-closed loan proxy is never read.
      const saveIdle =
        'saveIdle' in queue && typeof queue.saveIdle === 'function' ? queue.saveIdle.bind(queue) : undefined;
      const withdrawIdle =
        saveIdle && 'withdrawIdle' in queue && typeof queue.withdrawIdle === 'function'
          ? queue.withdrawIdle.bind(queue)
          : undefined;
      const resumed =
        withdrawIdle &&
        agent.registerHook({
          name: 'feedback-withdraw-inferred-on-resume',
          description: 'Withdraw inferred idle questions when the session resumes.',
          event: 'agent_start',
          handle: () => withdrawIdle(sessionId),
        } satisfies PoHeadlessHook<'agent_start'>);
      const provided =
        saveIdle && 'withdrawPending' in queue && typeof queue.withdrawPending === 'function'
          ? settled.then(() =>
              disposed
                ? async () => undefined
                : scope.provide(PO_USER_FEEDBACK_CONTRACT, {
                    questionsSchema: { ...QuestionParamsSchema.properties.questions },
                    // Autonomous Voice has no one reading cards; feedback.ask refuses for the same reason.
                    cardsAvailable: () => !voiceActive(),
                    async save({ requestId, questions, expiresInMinutes }) {
                      if (disposed) throw new Error('Feedback session is closed.');
                      const params = { questions, expiresInMinutes };
                      if (!Check(QuestionParamsSchema, params))
                        throw new Error('Invalid feedback question parameters.');
                      return saveIdle(sessionId, requestId, params);
                    },
                    async withdraw(id) {
                      await queue.withdrawPending(sessionId, id);
                    },
                  }),
            )
          : Promise.resolve(() => undefined);
      settled = settled.then(() => provided.then(() => undefined)).catch(report);
      // The queue subscribes to onAdmissionReady and owns the unsubscribe handle.
      created.start();
      return () => {
        disposed = true;
        stopVoice?.();
        created.dispose();
        if (session === created) session = undefined;
        settled = settled.then(() =>
          runCleanups(
            [() => resumed?.dispose(), async () => (await provided)(), stopNamespace],
            'User-feedback binding cleanup failed.',
          ).catch(report),
        );
      };
    };

    // A hub-less session builds the host root itself and nothing binds it in the scope.
    const local = yield* hostRoot.tag;
    const stop =
      local !== undefined && scope.resolve(FEEDBACK_ROOT_SERVICE) === undefined
        ? (attach(local) ?? (() => undefined))
        : scope.followDeferredDestructive
          ? scope.followDeferredDestructive(FEEDBACK_ROOT_SERVICE, attach)
          : scope.follow(FEEDBACK_ROOT_SERVICE, attach);
    yield* Effect.promise(() => settled);
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        stop();
        await settled;
        await runCleanups(
          [() => coordinator.shutdown(), () => coordinator.waitForIdle()],
          'User-feedback cleanup failed.',
        );
      }),
    );
    return { coordinator, voiceActive, current: () => session, translate } satisfies UserFeedbackServerScope;
  }),
  {
    id: '@agimon-ai/po-user-feedback/session',
    exclusive: true,
    inject: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    publishes: [PO_USER_FEEDBACK_CONTRACT],
  },
);
