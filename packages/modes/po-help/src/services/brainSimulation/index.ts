import { defineServiceContract, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import type { BrainSimulation } from './type';

// Private bindings, never published as package contracts.
export const brainSimulationContracts = {
  workspace: defineServiceContract<BrainSimulation>()('help/brain-simulation', {
    scope: 'workspace',
    description: 'Brain simulation toggle for this workspace.',
  }),
  session: defineServiceContract<BrainSimulation>()('help/brain-simulation', {
    scope: 'session',
    description: 'Brain simulation toggle for this session.',
  }),
};

export function createBrainSimulation(scopeId: string): BrainSimulation {
  let enabled = false;
  let disposed = false;
  const check = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (disposed) throw new Error('Brain simulation scope is disposed.');
  };
  return {
    scopeId,
    simulation(signal) {
      check(signal);
      return { enabled };
    },
    setSimulation(value, signal) {
      check(signal);
      if (typeof value?.enabled !== 'boolean') throw new Error('Simulation enabled must be a boolean.');
      enabled = value.enabled;
      return { enabled };
    },
    dispose() {
      disposed = true;
    },
  };
}

/**
 * Binds `level`'s simulation state for the enclosing root's lifetime. Outer roots also run as fallbacks
 * inside a standalone session, so a root mounted at any other level binds nothing.
 */
export const provideBrainSimulation = (level: keyof typeof brainSimulationContracts) =>
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (scope.level !== level) return;
    const state = createBrainSimulation(scope.id);
    yield* Effect.acquireRelease(
      Effect.promise(() => scope.provide(brainSimulationContracts[level], state)).pipe(
        Effect.onError(() => Effect.sync(() => state.dispose())),
      ),
      (release) => Effect.sync(() => state.dispose()).pipe(Effect.andThen(Effect.promise(release))),
    );
  });
