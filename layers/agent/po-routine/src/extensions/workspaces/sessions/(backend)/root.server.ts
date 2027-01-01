import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { operationalQuery } from '@agimon-ai/po-core/intelligence';
import { PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { defineRoot, defineService, PoInvocation, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { PO_EVIDENCE_CHECK_CONTRACT, PO_REVIEW_CONTRACT, type PoEvidenceCheckService } from '@agimon-ai/po-core/review';
import {
  defineServiceContract,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PROFILE_RUNTIME_CONTRACT, PROFILE_TENANCY_CONTRACT } from '@agimon-ai/po-profile';
import type { TaskService } from '@agimon-ai/po-task/taskService';
import { Context, Effect } from 'effect';

import { PO_ROUTINE_CONTRACT } from '../../../../schemas/routineService';
import {
  createRoutineIntelligenceContributor,
  createRoutineSessionTenancyVerifier,
} from '../../../../services/intelligenceContribution';
import { routineSource } from '../../../../services/operationalSource';
import { mountRoutine } from '../../../../services/routine';
import type { RoutineInspectionService } from '../../../../services/routine/type';

/** Structural key for po-task's session service contract, resolved by name without a static runtime import. */
const PO_TASK_CONTRACT = defineServiceContract<TaskService>()('po/task', {
  scope: 'session',
  description: 'Inspect session tasks, reconcile protected standing work and verify completion.',
});
const SESSION_ROOT_ID = '@agimon-ai/po-routine/session';
const SessionRootValue = Context.Service<
  PoRootIdentity<typeof SESSION_ROOT_ID>,
  RoutineInspectionService & PoEvidenceCheckService
>(SESSION_ROOT_ID);
const readInspectionService = Effect.map(SessionRootValue, (routine): RoutineInspectionService => ({
  inspect: () => routine.inspect(),
})) as unknown as Effect.Effect<RoutineInspectionService>;
const readEvidenceCheck = Effect.map(SessionRootValue, (routine): PoEvidenceCheckService => ({
  ready: () => routine.ready(),
  check: (request, signal) => routine.check(request, signal),
})) as unknown as Effect.Effect<PoEvidenceCheckService>;
const root = defineRoot(
  Effect.gen(function* () {
    const host = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const tasks = yield* PO_TASK_CONTRACT;
    const { taskProgress } = yield* Effect.promise(() => import('@agimon-ai/po-task/taskService'));
    const readApplied = () => scope.resolve(PROFILE_RUNTIME_CONTRACT)?.readApplied?.();
    const routine = mountRoutine(tasks, {
      taskProgress,
      invocation: yield* PoInvocation,
      applied: readApplied,
      approval: () => scope.resolve(PO_APPROVAL_CONTRACT),
      reviewer: () => scope.resolve(PO_REVIEW_CONTRACT),
      entries: () => host.context.session.entriesNewestFirst(),
      now: Date.now,
    });
    let active = true;
    // Optional registration: absent po/intelligence foundation leaves po-routine fully functional.
    const stopIntelligence = scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
      let bindingActive = true;
      const isBindingActive = () => active && bindingActive;
      const registration = intelligence.register(
        createRoutineIntelligenceContributor({
          readApplied,
          verifySourceTenancy: createRoutineSessionTenancyVerifier({
            readApplied,
            readTenancy: () => scope.resolve(PROFILE_TENANCY_CONTRACT),
            readStarter: () => scope.resolve(PO_SERVER_HOST_CONTRACT)?.context.startedBy,
            readWorkspaceId: () => scope.resolve(PO_SERVER_HOST_CONTRACT)?.context.workspaceId,
            readSessionId: () => host.context.sessionId,
            isActive: isBindingActive,
          }),
          inspect: () => routine.inspect(),
          taskProgress,
          isActive: isBindingActive,
        }),
      );
      return () => {
        bindingActive = false;
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false;
        stopIntelligence();
        routine.dispose();
      }),
    );
    scope.answer(operationalQuery('po-routine'), routineSource(routine));
    return routine;
  }),
  {
    // Task completion and coverage hooks have a single owner per session.
    exclusive: true,
    id: SESSION_ROOT_ID,
    services: [
      defineService(PO_ROUTINE_CONTRACT, readInspectionService),
      defineService(PO_EVIDENCE_CHECK_CONTRACT, readEvidenceCheck),
    ],
    inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT, PO_TASK_CONTRACT],
  },
);
export default root;
