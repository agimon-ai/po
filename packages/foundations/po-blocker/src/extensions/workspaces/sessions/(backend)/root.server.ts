import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import {
  PO_OBJECTIVE_LINK_CONTRACT,
  PO_TASK_RECOVERY_CONTRACT,
  PO_POSITIONS_CONTRACT,
  PO_OPERATIONAL_BLOCKERS_CONTRACT,
} from '@agimon-ai/po-core/hubChannel';
import { operationalQuery, PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { stallEvidenceQuery } from '@agimon-ai/po-core/notification';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WAKE_RECORDS_CONTRACT } from '@agimon-ai/po-wake';
import { Effect } from 'effect';

import { blockerOrigin } from '../../../../services/blockerAuthority';
import { createBlockerNamespace } from '../../../../services/blockerNamespace';
import { blockerProjection } from '../../../../services/blockerProjection';
import { blockerRecords, blockerSignals, escalatedBlockers } from '../../../../services/wakeProvider/session';
/** Offers `blockers` to code mode in this session while code mode is bound. */
export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const access = {
      origin: () =>
        blockerOrigin(
          host.context.workspaceId,
          host.context.sessionId ?? agent.context.sessionId,
          scope.resolve(PO_POSITIONS_CONTRACT),
        ),
      service: () => scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT),
    };
    const releaseStalls = scope.answer(stallEvidenceQuery('po-blocker'), () => () => escalatedBlockers(access));
    const release = scope.answer(operationalQuery('po-blocker'), blockerProjection(access));
    const stopWake = scope.follow(PO_WAKE_RECORDS_CONTRACT, (wake) => {
      // No approved host attestation of automatic recovery for these records.
      const recoveryAvailable = false;
      const remove = wake.register(blockerRecords(access, recoveryAvailable));
      const stop = scope.follow(PO_OPERATIONAL_BLOCKERS_CONTRACT, (service) =>
        service.onChanged(() => wake.notifyChanged?.()),
      );
      return () => {
        stop();
        remove();
      };
    });
    const stopSignals = scope.follow(PO_INTELLIGENCE_CONTRACT, (engine) => {
      const registration = engine.register(blockerSignals(access));
      return () => registration.dispose();
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stopSignals();
        stopWake();
        releaseStalls();
        release();
      }),
    );
    // Code mode may come and go while the session runs; each binding gets its own registration.
    const stop = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const closed = new AbortController();
      const namespace = createBlockerNamespace({
        sessionId: host.context.sessionId ?? agent.context.sessionId,
        origin: () =>
          blockerOrigin(
            host.context.workspaceId,
            host.context.sessionId ?? agent.context.sessionId,
            scope.resolve(PO_POSITIONS_CONTRACT),
          ),
        service: () => scope.resolve(PO_OPERATIONAL_BLOCKERS_CONTRACT),
        verifyLink: async (origin, entity) =>
          entity.kind === 'task'
            ? scope.resolve(PO_TASK_RECOVERY_CONTRACT)?.exists(entity)
            : scope.resolve(PO_OBJECTIVE_LINK_CONTRACT)?.verify(origin, entity),
        assertAvailable: () => {
          closed.signal.throwIfAborted();
          agent.assertActive('@agimon-ai/po-blocker');
        },
      });
      const registration = codemode.register('@agimon-ai/po-blocker', namespace);
      return () => {
        closed.abort();
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return undefined;
  }),
  {
    id: '@agimon-ai/po-blocker/session',
    exclusive: true,
    inject: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
  },
);
