import { PO_CONFIG_CONTRACT, PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_LINT_VERDICT_CONTRACT, type PoLintVerdictService } from '@agimon-ai/po-core/lintVerdict';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { defineRoot, defineService, PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { PO_REVIEW_ACTIVITY_CONTRACT, PO_REVIEW_CONTRACT } from '@agimon-ai/po-core/review';
import {
  PO_FS_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_CODE_LINT_PROVIDER_QUERY } from '@agimon-ai/po-review/codeLint';
import { PO_DELEGATION_CONTRACT } from '@agimon-ai/po-session/delegation';
import { Deferred, Effect, Path } from 'effect';
import { Digest } from 'effect/crypto';

import { CODE_REVIEW_CHANNEL } from '../../../../constants/codeReview';
import {
  FILE_EDIT_CHANGES_CONTRACT,
  LINT_EXECUTION_CONTRACT,
  LINT_LIMITER_CONTRACT,
  LINT_STATE_CONTRACT,
  type LintFileChanges,
} from '../../../../schemas/contracts';
import { publishLintLatentOffers } from '../../../../services/latentOffers';
import { createLintNamespace } from '../../../../services/lintNamespace';
import type { ReviewAgentBinding } from '../../../../services/reviewAgent/type';
import { createSessionReview } from '../../../../services/sessionReview';
import type { LintSessionRoot, SessionReviewRuntime } from '../../../../services/sessionReview/type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const ROOT_ID = '@agimon-ai/po-lint/session';

/** The root value: what the cockpit routes and the session contract services read. */
interface LintSessionValue extends LintSessionRoot {
  /** The live runtime, absent while it restarts. */
  live(): SessionReviewRuntime | undefined;
  readonly sessionId: string;
}

// Core composes a root's `services` on top of its layer, so they read the root value. The cast only
// hides that self-reference from the compile gate, which checks services against enclosing grants.
const sessionValue = Effect.suspend(() => lintSessionRoot.tag) as Effect.Effect<LintSessionValue>;

const lintVerdict = Effect.map(sessionValue, (session): PoLintVerdictService => ({
  sessionId: session.sessionId,
  currentVerdict: (packageName, contentRevision, sourceStamp) =>
    session.live()?.lintVerdict?.currentVerdict(packageName, contentRevision, sourceStamp),
}));

/** One session's review runtime over the workspace review state and the host-wide limiter. */
const lintSessionRoot = defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const agent = yield* PoHeadlessHost;
    const fs = yield* PO_FS_CONTRACT;
    const moduleLoader = yield* PO_MODULE_LOADER_CONTRACT;
    const config = yield* PO_CONFIG_CONTRACT;
    const reviewConfig = yield* PO_REVIEW_CONFIG_CONTRACT;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const invocation = yield* PoInvocation;
    const limiter = yield* LINT_LIMITER_CONTRACT;
    const workspace = yield* LINT_STATE_CONTRACT;
    const execution = agent.context;
    const { sessionId } = execution;
    const hostContext = host.context;
    let live: SessionReviewRuntime | undefined;
    const homeDirectory = hostContext.homeDirectory ?? execution.environment.HOME;
    if (!homeDirectory) return yield* Effect.die(new Error('po-lint requires an admitted home directory.'));
    const directEvents = hostContext.directEvents;
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    let reviewAgent: ReviewAgentBinding | undefined;
    let fileChanges: LintFileChanges | undefined;
    let hold: { update(): void } | undefined;
    const runtime = yield* Effect.acquireRelease(
      Effect.promise(() =>
        createSessionReview({
          reviewFreshness: () => scope.resolve(PO_REVIEW_CONTRACT)?.freshness,
          reviewActivity: () => scope.resolve(PO_REVIEW_ACTIVITY_CONTRACT),
          lintExecution: () => scope.resolve(LINT_EXECUTION_CONTRACT),
          fileChanges: () => fileChanges,
          holdChanged: () => hold?.update(),
          fs,
          path,
          moduleLoader,
          digest,
          invocation,
          reviewConfig,
          modelTiers: () => scope.resolve(PO_MODEL_TIERS_CONTRACT),
          // Read at use time: po/lang and the person's locale may come and go.
          t: (key, fallback, vars) =>
            scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
            formatMessage(fallback, vars),
          execution,
          subscribeSelection: agent.subscribeSelection?.bind(agent),
          ...(agent.inspectSessionExtension
            ? { inspectSessionExtension: (layer: string) => agent.inspectSessionExtension!(layer) }
            : {}),
          snapshot: config.getSnapshot(),
          homeDirectory,
          global: limiter,
          workspace,
          signal,
          reviewAgent: () => reviewAgent,
          // The hub channel relays these frames to the cockpit; without a bus nothing listens.
          ...(directEvents
            ? {
                publish: (view) => {
                  // A queued frame can finish after host access is revoked but before the finalizer aborts lifetime.
                  try {
                    directEvents.publish(CODE_REVIEW_CHANNEL, sessionId, view);
                  } catch (error) {
                    if (error instanceof Error && error.message === 'Host activation ended.') return;
                    throw error;
                  }
                },
              }
            : {}),
        }),
      ),
      (owned) =>
        Effect.promise(async () => {
          live = undefined;
          lifetime.abort(new Error('Lint session closed.'));
          owned.dispose();
          await owned.join?.();
        }),
    );
    const cleanups: Array<() => void | Promise<void>> = [];
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => runCleanups(cleanups.reverse(), 'po-lint session cleanup failed.')),
    );
    live = runtime;
    // A running settled-session review holds the session, so it is not reported finished before findings land.
    const stopWork = scope.follow(PO_BACKGROUND_WORK_CONTRACT, (work) => {
      const registration = work.register({ provider: 'po-lint', listActiveWork: () => runtime.listActiveWork() });
      hold = registration;
      return () => {
        if (hold === registration) hold = undefined;
        registration.dispose();
      };
    });
    cleanups.push(stopWork);
    if (runtime.reviewer) {
      const reviewer = runtime.reviewer;
      const stopReviewActivity = scope.follow(PO_REVIEW_ACTIVITY_CONTRACT, (activity) => {
        const registration = activity.register(reviewer);
        return () => registration.dispose();
      });
      cleanups.push(stopReviewActivity);
    }
    const stopChanges = scope.follow(FILE_EDIT_CHANGES_CONTRACT, (binding) => {
      if (binding.sessionId !== sessionId) return undefined;
      fileChanges = binding;
      const unsubscribe = binding.subscribe((paths) => runtime.observeChanges(paths));
      return () => {
        unsubscribe();
        if (fileChanges === binding) fileChanges = undefined;
      };
    });
    cleanups.push(stopChanges);
    // The team layer owns delegation; without it review stays at rules and preflight.
    const stopDelegation = scope.follow(PO_DELEGATION_CONTRACT, (service) => {
      const withdrawn = Deferred.makeUnsafe<void>();
      const binding: ReviewAgentBinding = { scope, service, withdrawn };
      reviewAgent = binding;
      runtime.publishView();
      return () => {
        Deferred.doneUnsafe(withdrawn, Effect.void);
        if (reviewAgent === binding) reviewAgent = undefined;
        runtime.publishView();
      };
    });
    cleanups.push(stopDelegation);
    // Replacements restore during construction. Cold starts wait for tool admission.
    if (!agent.context.session.started) {
      let restored = false;
      const stop = agent.context.session.onAdmissionReady?.(() => {
        if (restored || signal.aborted) return;
        restored = true;
        return runtime.restore();
      });
      if (stop) cleanups.push(stop);
    }
    for (const hook of runtime.hooks) {
      const registration = agent.registerHook(hook);
      cleanups.push(() => registration.dispose());
    }
    const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const binding = new AbortController();
      const namespace = createLintNamespace(sessionId, runtime, AbortSignal.any([signal, binding.signal]));
      const registration = codemode.register('@agimon-ai/po-lint', {
        ...namespace,
        bind(run) {
          agent.assertActive('@agimon-ai/po-lint');
          binding.signal.throwIfAborted();
          return namespace.bind(run);
        },
      });
      return () => {
        binding.abort();
        registration.dispose();
      };
    });
    cleanups.push(stopCodemode);
    cleanups.push(publishLintLatentOffers(scope));
    // Tells Review this session enforces code lint, so it skips its 'po-lint is not loaded' hint.
    if (runtime.hooks.length) cleanups.push(scope.answer(PO_CODE_LINT_PROVIDER_QUERY, () => true));
    runtime.publishView();
    const value: LintSessionValue = {
      runtime: () => live,
      live: () => live,
      sessionId,
    };
    return value;
  }),
  {
    id: ROOT_ID,
    exclusive: false,
    inject: [
      PoHeadlessHost,
      PO_FS_CONTRACT,
      PO_MODULE_LOADER_CONTRACT,
      PO_CONFIG_CONTRACT,
      PO_REVIEW_CONFIG_CONTRACT,
      LINT_LIMITER_CONTRACT,
      LINT_STATE_CONTRACT,
    ],
    services: [defineService(PO_LINT_VERDICT_CONTRACT, lintVerdict)],
  },
);

export default lintSessionRoot;
