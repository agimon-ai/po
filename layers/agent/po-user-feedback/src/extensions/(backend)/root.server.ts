import {
  PO_FEEDBACK_PROGRESS_CONTRACT,
  PO_FEEDBACK_WAIT_CONTRACT,
  PO_LEGACY_BLOCKER_SOURCE_CONTRACT,
  PO_POSITIONS_CONTRACT,
} from '@agimon-ai/po-core/hubChannel';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { type ScopedPoDbSessionHook, PO_DB_STATUS_CONTRACT, usePoDb } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';
import { Deferred, Effect, FiberSet } from 'effect';

import { FEEDBACK_BLOCKERS_DISABLED_ENV } from '../../constants/feedback';
import { FEEDBACK_ROOT_SERVICE, type FeedbackRoot } from '../../services/feedbackRoot/type';
import { queries } from '../../services/feedbackStore/queries';
import { interventionRecorder } from '../../services/interventionTelemetry';
import { createLegacyBlockerSource } from '../../services/positionBlockers';
import { createFeedbackGlobalRoot } from './_lib/feedbackGlobalRoot';
import { createFeedbackProgress } from './_lib/progress';

/**
 * The durable feedback queue lives in the `feedback` namespace of `po/db`. Each `po/db` binding builds the queue
 * and on the host level binds it as `FEEDBACK_ROOT_SERVICE`. Without `po/db` the root value is undefined: no durable
 * feedback. `po/db-status` is read, not injected, so a scope without it never waits on it.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const { background } = invocation;
    const lifetime = yield* FiberSet.makeRuntimePromise();
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const first = yield* Deferred.make<FeedbackRoot | undefined>();
    const settle = (value: FeedbackRoot | undefined) => void run(Deferred.succeed(first, value));
    const { environment } = host.context;
    const rawBlockersDisabled = environment?.[FEEDBACK_BLOCKERS_DISABLED_ENV]?.trim().toLowerCase();
    const newBlockersDisabled = rawBlockersDisabled === '1' || rawBlockersDisabled === 'true';
    if (newBlockersDisabled)
      host.context.onNotice(
        `Feedback: new blockers are paused (${FEEDBACK_BLOCKERS_DISABLED_ENV}); existing blockers remain readable and resolvable.`,
      );
    // The live generation's teardown, awaited on close so it runs before the lifetime fibers are interrupted.
    let active: Deferred.Deferred<void> | undefined;
    const onSessionRemoved: ScopedPoDbSessionHook = async (sessionId, tx) => {
      await queries(tx)
        .deleteRecords()
        .where(sql`session_id = ${sessionId}`);
      // A position's blocker belongs to the position and outlives the session that raised it.
      await queries(tx)
        .deleteBlockerSends()
        .where(
          sql`blocker_id IN (SELECT blocker_id FROM ${queries(tx).tables.blockers} WHERE session_id = ${sessionId} AND author_position_id IS NULL)`,
        );
      await queries(tx)
        .deleteBlockers()
        .where(sql`session_id = ${sessionId} AND author_position_id IS NULL`);
    };
    const stop = usePoDb(scope, {
      onSessionRemoved,
      onBind: async (namespace) => {
        const opened = await createFeedbackGlobalRoot({
          host: host.context,
          lifetime: { background, runExit: (program) => lifetime(Effect.exit(program)) },
          database: namespace,
          followChart: (blockers) => scope.follow(PO_POSITIONS_CONTRACT, (chart) => blockers.follow(chart)),
          newBlockersDisabled,
          onIntervention: interventionRecorder(invocation),
        });
        const releases: (() => Promise<void> | void)[] = [];
        try {
          // Only a host scope owns the shared queue; a hub-less session keeps it to itself.
          if (opened.value !== undefined && scope.level === 'host') {
            releases.push(await scope.provide(FEEDBACK_ROOT_SERVICE, opened.value));
            releases.push(await scope.provide(PO_FEEDBACK_PROGRESS_CONTRACT, createFeedbackProgress(opened.value)));
            const { blockers, readWait } = opened.value;
            if (readWait) releases.push(await scope.provide(PO_FEEDBACK_WAIT_CONTRACT, { read: readWait }));
            if (blockers)
              releases.push(
                await scope.provide(PO_LEGACY_BLOCKER_SOURCE_CONTRACT, createLegacyBlockerSource(blockers)),
              );
          }
        } catch (error) {
          for (const release of releases.reverse()) await release();
          await opened.dispose();
          throw error;
        }
        settle(opened.value);
        const done = await run(Deferred.make<void>());
        active = done;
        return async () => {
          try {
            for (const release of releases.reverse()) await release();
            await opened.dispose();
          } finally {
            await run(Deferred.succeed(done, undefined));
            if (active === done) active = undefined;
          }
        };
      },
      onUnavailable: (message, error) => {
        host.context.onNotice(
          `Feedback: durable feedback is unavailable: ${message}${error instanceof Error ? `: ${error.message}` : ''}`,
        );
        settle(undefined);
      },
    });
    // A scope that reaches no po/db at all (a hub-less session without a host database) keeps no durable feedback
    // instead of waiting; a later po/db binding still binds the queue contract.
    if (scope.resolve(PO_DB_STATUS_CONTRACT) === undefined) settle(undefined);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Effect.sync(() => stop());
        const pending = active;
        if (pending !== undefined) yield* Deferred.await(pending);
      }),
    );
    return yield* Deferred.await(first);
  }),
  {
    id: '@agimon-ai/po-user-feedback/host',
    exclusive: true,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    publishes: [FEEDBACK_ROOT_SERVICE, PO_FEEDBACK_WAIT_CONTRACT, PO_LEGACY_BLOCKER_SOURCE_CONTRACT],
  },
);
