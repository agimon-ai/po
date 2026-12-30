import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createPlanModes, PLAN_MODES_CONTRACT, PLAN_OWNER_SETTINGS } from '../../services/planModes';
import type { PlanModes } from '../../services/planModes/type';

/**
 * The host's one copy of the plan mode lists, bound where every session root resolves it, so a write from
 * Settings or `planAdmin` reaches every open picker. A host with no shared copy keeps one of its own.
 */
export default defineRoot(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const owner = scope.resolve(PLAN_OWNER_SETTINGS);
    const owned = host.scope === 'host' ? createPlanModes(true, invocation, !!owner) : undefined;
    if (owned) {
      if (owner) {
        const stop = owner.onChange(() => owned.refreshHost());
        yield* Effect.addFinalizer(() => Effect.sync(stop));
      }
      const release = yield* Effect.promise(() => scope.provide(PLAN_MODES_CONTRACT, owned));
      yield* Effect.addFinalizer(() => Effect.promise(release));
    }
    let fallback: PlanModes | undefined;
    // Read at use time: the host's shared copy may bind after this level started.
    const planModes = (): PlanModes =>
      owned ?? scope.resolve(PLAN_MODES_CONTRACT) ?? (fallback ??= createPlanModes(false, invocation, !!owner));
    return { planModes };
  }),
  { exclusive: true, id: '@agimon-ai/po-plan/host', inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT] },
);
