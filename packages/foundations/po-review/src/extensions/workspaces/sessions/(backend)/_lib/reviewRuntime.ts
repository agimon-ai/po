import { humanInputProjection } from '@agimon-ai/po-agent/sessionFormat';
import {
  createReviewConfigService,
  PO_CONFIG_CONTRACT,
  PO_REVIEW_CONFIG_CONTRACT,
  type ReviewConfigService,
} from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PO_WEB_SEARCH_CONTRACT, PoHeadlessHost, type PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { PO_LINT_REVIEW_CONTRACT, type PoLintReviewService } from '@agimon-ai/po-core/lintReview';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { PO_OPERATION_REVIEWERS_CONTRACT, type PoOperationReviewers } from '@agimon-ai/po-core/operationHook';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_REVIEW_ACTIVITY_CONTRACT,
  PO_REVIEW_CONTRACT,
  REVIEW_CHANNEL,
  type PoReviewActivityService,
  type PoReviewService,
  type ReviewResult,
} from '@agimon-ai/po-core/review';
import {
  defineServiceContract,
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SHELL_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Cause, Context, Effect, Exit, Layer, Logger, Path, Queue, Result } from 'effect';
import { Digest } from 'effect/crypto';

import { PO_CODE_LINT_PROVIDER_QUERY } from '../../../../../schemas/codeLint';
import { parsePoReviewPackageConfig } from '../../../../../schemas/packageConfig';
import { PO_REVIEW_GUARD_CONTRACT, type PoReviewGuardService } from '../../../../../schemas/reviewGuard';
import { createGuardCheckpointStore } from '../../../../../services/guardCheckpoint';
import { publishReviewLatentOffers } from '../../../../../services/latentOffers';
import { createReviewService } from '../../../../../services/review';
import { REVIEW_PROMPTS } from '../../../../../services/review/prompts';
import type { ReviewBrowser } from '../../../../../services/review/type';
import { createReviewActivity } from '../../../../../services/reviewActivity';
import { createReviewEscalation, REVIEW_GUIDANCE_MESSAGE_TYPE } from '../../../../../services/reviewEscalation';
import { createReviewFreshnessService } from '../../../../../services/reviewFreshness';
import { createReviewGuardService } from '../../../../../services/reviewGuard';
import { createReviewNamespace } from '../../../../../services/reviewNamespace';
import { createReviewRounds } from '../../../../../services/reviewRounds';
import type { ReviewRoundsLedger } from '../../../../../services/reviewRounds/type';
import { createReviewsConfigLoader } from '../../../../../services/reviewsConfig';
import { WorkspaceEngine } from '../../../../../services/workspaceEngine';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const reviewBrowser = defineServiceContract<ReviewBrowser>()('po/browse', {
  scope: 'session',
  description: 'Read the reviewed browser page without navigating or modifying it.',
});

const buildReviewRoot = Effect.gen(function* () {
  const agent = yield* PoHeadlessHost;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const invocation = yield* PoInvocation;
  const runEffect = async <A, E>(effect: Effect.Effect<A, E>, runSignal?: AbortSignal): Promise<A> => {
    const exit = await invocation.runExit(effect, { signal: runSignal });
    if (Exit.isSuccess(exit)) return exit.value;
    if (Cause.hasInterruptsOnly(exit.cause)) {
      const reason = runSignal?.reason;
      throw reason instanceof Error ? reason : new DOMException('Operation aborted', 'AbortError');
    }
    const failure = Cause.findError(exit.cause);
    if (Result.isSuccess(failure)) {
      const failureValue = failure.success;
      const error =
        typeof failureValue === 'object' &&
        failureValue !== null &&
        '_tag' in failureValue &&
        failureValue._tag === 'ReviewRunFailure' &&
        'cause' in failureValue
          ? failureValue.cause
          : failureValue;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    const defect = Cause.squash(exit.cause);
    throw defect instanceof Error ? defect : new Error(String(defect), { cause: defect });
  };
  const owner = new AbortController();
  const signal = owner.signal;

  const homeDirectory = host.context.homeDirectory ?? agent.context.environment.HOME;
  const record = (log: Effect.Effect<void>) =>
    log.pipe(
      Effect.updateService(
        Logger.CurrentLoggers,
        (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
      ),
      // Review telemetry is best-effort: a failed log must not fail the review or log back into the exporter.
      Effect.catchCause(() => Effect.void),
    );

  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const defaults = parsePoReviewPackageConfig(undefined);
  let shared: ReviewConfigService | undefined;
  let standalone: ReviewConfigService | undefined;
  const stopShared = scope.follow(PO_REVIEW_CONFIG_CONTRACT, (service) => {
    shared = service;
    return () => {
      shared = undefined;
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopShared));
  const stopConfig = scope.follow(PO_CONFIG_CONTRACT, (config) => {
    const local = createReviewConfigService({
      fs,
      path,
      digest,
      invocation,
      ...(homeDirectory === undefined ? {} : { homeDirectory }),
      environment: agent.context.environment,
      getConfigService: () => config,
    });
    standalone = local;
    return () => {
      standalone = undefined;
      local.dispose();
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopConfig));
  // Register the review prompts for prompts.list/read; each review composes them at build time.
  const stopPrompts = scope.follow(PO_MODEL_PROMPTS_CONTRACT, (prompts) => prompts.register(REVIEW_PROMPTS));
  yield* Effect.addFinalizer(() => Effect.sync(stopPrompts));

  const telemetryQueue = yield* Queue.dropping<Effect.Effect<void>>(64);

  const engine = yield* WorkspaceEngine;
  const configLoader = createReviewsConfigLoader(
    {
      fs: fs,
      cwd: agent.context.cwd,
      ...(homeDirectory === undefined ? {} : { homeDirectory }),
    },
    engine.prepareDocument,
  );

  const agentDir = piAgentDirectory(agent.context.environment, homeDirectory ?? agent.context.cwd, path);
  const freshness = createReviewFreshnessService({
    fs,
    path,
    baseDirectory: path.join(agentDir, 'po-review', 'freshness'),
    sessionId: agent.context.sessionId,
    lookupReviewReceipt: async (binding) =>
      scope.resolve(PO_APPROVAL_CONTRACT)?.lookupReviewReceipt?.(binding) ?? {
        state: 'unavailable',
        reason: 'Review approvals are unavailable.',
      },
  });
  const rawReviewService: PoReviewService = createReviewService({
    freshness,
    execution: agent.context,
    webSearch: () => scope.resolve(PO_WEB_SEARCH_CONTRACT),
    hostNetwork: () => scope.resolve(PO_HOST_NETWORK_CONTRACT),
    onWebReadDiagnostic: (event) => {
      const log = event.recovery === 'read' ? Effect.logInfo : Effect.logWarning;
      Queue.offerUnsafe(telemetryQueue, log('review.web_read', event));
    },
    browser: () => scope.resolve(reviewBrowser),
    shell: () => scope.resolve(PO_SHELL_CONTRACT),
    modelTiers: () => scope.resolve(PO_MODEL_TIERS_CONTRACT),
    prompts: () => scope.resolve(PO_MODEL_PROMPTS_CONTRACT),
    runEffect,
    loadConfig: (loadSignal) => configLoader.load(loadSignal),
    fs: fs,
    reviewConfig: () => shared ?? standalone,
    fallback: defaults.reviewFallback,
    timeoutMs: defaults.reviewTimeoutMs,
    signal,
  });

  const runReview = (reviewSignal: AbortSignal, run: (signal: AbortSignal) => Promise<ReviewResult>) =>
    runEffect(
      Effect.tryPromise({
        try: run,
        catch: (cause) => ({ _tag: 'ReviewRunFailure' as const, cause }),
      }).pipe(
        Effect.tap((result) =>
          record(Effect.logDebug('review.finished')).pipe(
            Effect.andThen(
              result.policyReadable === false ? record(Effect.logWarning('review.rules_unreadable')) : Effect.void,
            ),
          ),
        ),
      ),
      reviewSignal,
    );
  const reviewService: PoReviewService = {
    sessionId: rawReviewService.sessionId,
    freshness,
    matchRules: (request) => rawReviewService.matchRules(request),
    review: (request, reviewSignal) => runReview(reviewSignal, (signal) => rawReviewService.review(request, signal)),
    reviewGoal: (request, goal, reviewSignal) =>
      runReview(reviewSignal, (signal) => rawReviewService.reviewGoal!(request, goal, signal)),
  };

  const sessionId = agent.context.sessionId;
  const directEvents = host.context.directEvents;
  let ledger: ReviewRoundsLedger | undefined;
  const activity = createReviewActivity({
    sessionId,
    ledger: () => ledger!,
    // The hub channel relays these frames to the cockpit; without a bus nothing listens.
    ...(directEvents
      ? {
          publish: (view) => {
            // A debounced flush can run after host access is revoked but before finalizers dispose activity.
            try {
              directEvents.publish(REVIEW_CHANNEL, sessionId, view);
            } catch (error) {
              if (error instanceof Error && error.message === 'Host activation ended.') return;
              throw error;
            }
          },
        }
      : {}),
    onError: (error) => void invocation.runExit(record(Effect.logWarning('review.activity_failed', String(error)))),
  });
  ledger = createReviewRounds({
    path,
    fs,
    baseDirectory: path.join(agentDir, 'po-review', 'rounds'),
    sessionId: agent.context.sessionId,
    escalateAfter: (reviewerId) => activity.escalateAfter(reviewerId),
    legacyBudgetPath: path.join(
      agentDir,
      'po-review',
      'follow-ups',
      encodeURIComponent(agent.context.sessionId) + '.json',
    ),
    onCorrupt: (file, keptAs) =>
      void invocation.runExit(
        record(Effect.logWarning('review.rounds_corrupt', { file, keptAs: keptAs ?? 'not kept' })),
      ),
  });
  const rounds = ledger;
  yield* Effect.addFinalizer(() => Effect.sync(() => activity.dispose()));
  const escalation = createReviewEscalation({
    activity,
    ledger: () => rounds,
    ...(agent.context.client
      ? {
          notify: async (notice) => {
            await agent.context.client!.notify(notice);
          },
        }
      : {}),
    ...(host.context.publishAsks ? { publishAsks: (count, source) => host.context.publishAsks!(count, source) } : {}),
    ...(agent.context.session.admitMessage
      ? {
          admitMessage: (message, dedupeKey) =>
            agent.context.session.admitMessage!(message, 'followUp', dedupeKey).then(() => undefined),
        }
      : {}),
    onError: (error) => void invocation.runExit(record(Effect.logWarning('review.escalation_failed', String(error)))),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => escalation.dispose()));
  // Republish asks from the persisted ledger whenever the session starts.
  activity.changed();
  const guidanceHook = agent.registerHook({
    event: 'message_end',
    name: 'review-guidance-admitted',
    description: 'Mark Review guidance as admitted once Po receives it.',
    handle: async ({ message }) => {
      if (!message || typeof message !== 'object') return;
      const custom = message as { role?: unknown; customType?: unknown; details?: unknown };
      if (custom.role !== 'custom' || custom.customType !== REVIEW_GUIDANCE_MESSAGE_TYPE) return;
      const details = custom.details as { escalationId?: unknown } | undefined;
      if (typeof details?.escalationId === 'string') await escalation.admitted(details.escalationId);
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => guidanceHook.dispose()));
  // Only a plain person message resets the runaway cap; it never clears repeat escalations. Cockpit
  // requests and guidance are custom entries without humanAuthor, so they never reset it.
  const resetHook = agent.registerHook({
    event: 'message_end',
    name: 'review-reset-runaway-cap',
    description: 'Resume automatic reviews after a person sends a plain message.',
    handle: async ({ message, entryId }) => {
      if (
        typeof entryId !== 'string' ||
        !message ||
        typeof message !== 'object' ||
        !('role' in message) ||
        (message.role !== 'user' && message.role !== 'custom')
      )
        return;
      const [entry] = (await agent.context.session.readEntriesById?.([entryId])) ?? [];
      if (
        (entry?.durableKind === 'pi.user' && message.role === 'user') ||
        (entry?.durableKind === 'po.entry' && humanInputProjection(entry))
      )
        await rounds.resetOnPersonMessage();
      activity.changed();
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => resetHook.dispose()));
  const checkpoints = createGuardCheckpointStore({
    path,
    fs: fs,
    baseDirectory: `${agentDir.replace(/\/+$/u, '')}/po-review/guards`,
    sessionId: agent.context.sessionId,
  });

  const reviewGuardService: PoReviewGuardService = createReviewGuardService({
    sessionId: agent.context.sessionId,
    review: reviewService,
    checkpoints,
    grantDecisionStatus: (targetSessionId, approvalId) => {
      if (targetSessionId !== agent.context.sessionId) return Promise.resolve(undefined);
      return scope.resolve(PO_APPROVAL_CONTRACT)?.grantDecisionStatus?.(approvalId) ?? Promise.resolve(undefined);
    },
    onTelemetry: (event) => {
      if (event === 'review_guard.verdict' || event === 'review_guard.escalated') {
        Queue.offerUnsafe(telemetryQueue, Effect.logDebug(event));
      }
    },
  });

  const lintReviewAlias: PoLintReviewService = {
    sessionId: reviewService.sessionId,
    review: (request, reviewSignal) => reviewService.review(request, reviewSignal),
    matchRules: (request) => reviewService.matchRules(request),
  };

  const sessionStartHook: PoHeadlessHook<'session_start'> = {
    event: 'session_start',
    handle: async () => {
      if (scope.ask(PO_CODE_LINT_PROVIDER_QUERY, undefined) === true) return undefined;
      const loaded = await configLoader.load(signal);
      if (!loaded.hasCodeLintKeys) return undefined;
      return {
        message:
          'This workspace configures architectural code lint (plugins/patterns/extends/rules), but @agimon-ai/po-lint is not loaded in this session. Enable the `coding` layer via `extensions.enable({ layer: "coding" })` or add `coding` to your preset.',
      };
    },
  };

  const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    const registration = codemode.register(
      '@agimon-ai/po-review',
      createReviewNamespace({ sessionId: agent.context.sessionId, review: reviewService }),
    );
    return () => registration.dispose();
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopCodemode));
  const stopLatent = publishReviewLatentOffers(scope, configLoader);
  yield* Effect.addFinalizer(() => Effect.sync(stopLatent));

  yield* Effect.forkScoped(
    Effect.forever(
      Effect.flatMap(Queue.take(telemetryQueue), (event) =>
        Effect.promise((consumerSignal) =>
          invocation.runExit(record(event), { signal: AbortSignal.any([signal, consumerSignal]) }),
        ).pipe(Effect.catchCause(() => Effect.void)),
      ),
    ),
  );
  yield* Effect.addFinalizer(() => Queue.shutdown(telemetryQueue));
  yield* Effect.addFinalizer(() => Effect.sync(() => owner.abort()));

  return {
    activity,
    rounds,
    escalation,
    review: reviewService,
    reviewGuard: reviewGuardService,
    lintReview: lintReviewAlias,
    configLoader,
    sessionStartHook,
  };
});

export interface ReviewRuntimeId {
  readonly _poReviewRuntime: true;
}

/** The session's review services, built once and shared by the contracts and the session_start hook. */
export const ReviewRuntime = Context.Service<ReviewRuntimeId, Effect.Success<typeof buildReviewRoot>>(
  '@agimon-ai/po-review/runtime',
);

const runtimeLayer = Layer.effect(ReviewRuntime, buildReviewRoot);
const contractLayers = Layer.mergeAll(
  defineService(
    PO_REVIEW_ACTIVITY_CONTRACT,
    Effect.map(ReviewRuntime, (runtime): PoReviewActivityService => runtime.activity),
  ),
  defineService(
    PO_REVIEW_CONTRACT,
    Effect.map(ReviewRuntime, (runtime): PoReviewService => runtime.review),
  ),
  defineService(
    PO_REVIEW_GUARD_CONTRACT,
    Effect.map(ReviewRuntime, (runtime): PoReviewGuardService => runtime.reviewGuard),
  ),
  defineService(
    PO_LINT_REVIEW_CONTRACT,
    Effect.map(ReviewRuntime, (runtime): PoLintReviewService => runtime.lintReview),
  ),
  defineService(
    PO_OPERATION_REVIEWERS_CONTRACT,
    Effect.map(ReviewRuntime, (runtime): PoOperationReviewers => ({
      review: runtime.review,
      lint: runtime.lintReview,
    })),
  ),
);

export const services = [Layer.provideMerge(contractLayers, runtimeLayer)] as const;
